// Boots the real app.ts with two Picnic accounts against a stub of Homey and
// of Picnic, to test what having more than one changes: what the flow cards
// say about which account, what the tokens are called, whose cart a phone's barcode
// goes in and which account a dashboard widget is about.
import test, { mock } from 'node:test';
import assert from 'node:assert';
import https from 'https';
import { EventEmitter } from 'events';
import path from 'path';
import Module from 'module';
import type PicnicApp from '../app';
import type { PicnicHomey } from '../lib/baseclass';

// app.ts asks for 'homey', which only exists inside Homey
type Resolver = (this: unknown, request: string, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolver };
const resolve = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  if (request === 'homey') return path.join(__dirname, 'support', 'homey.ts');
  return resolve.call(this, request, ...rest);
};

const Picnic: typeof PicnicApp = require('../app');
const api: typeof import('../api') = require('../api');
const widget: typeof import('../widgets/delivery/api') = require('../widgets/delivery/api');

const MINUTE = 60 * 1000;

function iso(offset: number) {
  return new Date(Date.now() + offset).toISOString();
}

function settle() {
  return new Promise<void>(resolve => setTimeout(resolve, 20));
}

type Listener = (args: any, state: any) => any;

// What the stand-in Homey saw: the cards fired, the tokens made and what the
// widget was told.
interface Seen {
  fired: { card: string, tokens: any, state: any }[];
  listeners: Record<string, Listener>;
  tokens: Record<string, { title: string, value: unknown }>;
  realtime: any[];
  logged: string[];
}

// An app with two accounts, both signed in and between deliveries: the one
// that was there before there could be more, and Anne's.
async function boot() {
  const settings: Record<string, unknown> = {
    "accounts": [{ id: "default", name: "Stefan" }, { id: "a1", name: "Anne" }],
    "country": "nl",
    "username": "stefan",
    "password": "secret",
    "order_status": "groceries_delivered",
    "account.a1.country": "nl",
    "account.a1.username": "anne",
    "account.a1.password": "secret",
    "account.a1.order_status": "groceries_delivered"
  };

  const seen: Seen = { fired: [], listeners: {}, tokens: {}, realtime: [], logged: [] };

  const trigger = (id: string) => ({
    registerRunListener(listener: Listener) { if (listener) seen.listeners[id] = listener; return this; },
    registerArgumentAutocompleteListener() { return this; },
    on() { },
    trigger: async (tokens: any, state: any) => { seen.fired.push({ card: id, tokens, state }); },
    getArgumentValues: async () => []
  });

  // the action and condition cards, whose run listeners are kept to be run
  const card = (id?: string): any => ({
    registerRunListener(listener: Listener) { if (id) seen.listeners[id] = listener; return card(); },
    registerAutocompleteListener() { return card(); },
    registerArgumentAutocompleteListener() { return card(); },
    getArgument() { return card(); }
  });

  const homey = {
    log(message: string) { seen.logged.push(String(message)); },
    error() { },
    manifest: { version: "test" },
    settings: {
      get: (key: string) => (key in settings ? settings[key] : null),
      set: (key: string, value: unknown) => { settings[key] = value; },
      unset: (key: string) => { delete settings[key]; },
      getKeys: () => Object.keys(settings)
    },
    clock: { getTimezone: () => "Europe/Amsterdam" },
    i18n: { getLanguage: () => "en" },
    __: (key: string) => key,
    flow: {
      createToken: async (id: string, options: { title: string }) => {
        seen.tokens[id] = { title: options.title, value: undefined };
        return { id, setValue: async (value: unknown) => { if (seen.tokens[id]) seen.tokens[id].value = value; } };
      },
      unregisterToken: async (token: { id: string }) => { delete seen.tokens[token.id]; },
      getTriggerCard: (id: string) => trigger(id),
      getConditionCard: (id: string) => card("condition:" + id),
      getActionCard: (id: string) => card("action:" + id)
    },
    api: { realtime: async (event: string, payload: any) => { seen.realtime.push(payload); } },
    notifications: { createNotification: async () => { } }
  };

  const app = new Picnic();
  app.homey = Object.assign(homey, { app }) as unknown as PicnicHomey;
  await app.onInit();

  // Picnic as each account sees it: nothing ordered, and an empty cart
  app.accountList().forEach(account => {
    account.utils.getOrderStatus = async () => "[]";
    account.utils.getCart = async () => JSON.stringify({ total_price: 0, total_count: 0, items: [] });
    account.utils.getDeliveryPosition = async () => "";
  });

  settings["x-picnic-auth"] = "token";
  settings["account.a1.x-picnic-auth"] = "another";
  await settle();

  return { app, settings, seen };
}

async function stop(app: PicnicApp) {
  await app.onUninit();
  app._removeFailureHandlers();
}

// What Picnic answers once an order is placed for tomorrow morning.
function placedOrder() {
  return JSON.stringify([{
    delivery_id: "d2",
    status: "CURRENT",
    slot: { window_start: iso(20 * 60 * MINUTE), window_end: iso(21 * 60 * MINUTE), cut_off_time: iso(20 * MINUTE) },
    orders: [{ total_price: 4512 }]
  }]);
}

test('an order on the added account fires the trigger with its name as the account token', async () => {
  const { app, settings, seen } = await boot();

  try {
    const anne = app.account("a1")!;
    anne.utils.getOrderStatus = async () => placedOrder();
    await anne.pollOrder();

    assert.deepStrictEqual(seen.fired.map(fired => fired.card), ["groceries_ordered"]);
    assert.strictEqual(seen.fired[0].tokens.account, "Anne");
    assert.strictEqual(seen.fired[0].tokens.price, 45.12);

    // written down for Anne, and the main account still has nothing ordered
    assert.strictEqual(settings["account.a1.order_status"], "groceries_ordered");
    assert.strictEqual(settings["order_status"], "groceries_delivered");
  } finally {
    await stop(app);
  }
});

test('an order on the main account fires the same trigger, as it always did', async () => {
  const { app, seen } = await boot();

  try {
    const first = app.account()!;
    assert.strictEqual(first.id, "default");

    first.utils.getOrderStatus = async () => placedOrder();
    await first.pollOrder();

    assert.deepStrictEqual(seen.fired.map(fired => [fired.card, fired.tokens.account]), [["groceries_ordered", "Stefan"]]);
  } finally {
    await stop(app);
  }
});

test('a card that names no account is about the first one, and one that names a removed account fails', async () => {
  const { app, seen } = await boot();

  try {
    // what a flow from before there could be more accounts hands over
    assert.strictEqual(app.accountFor(undefined).id, "default");
    assert.strictEqual(app.accountFor({}).id, "default");
    assert.strictEqual(app.accountFor({ id: "a1", name: "Anne" }).id, "a1");
    assert.throws(() => app.accountFor({ id: "gone" }), /errors.account-gone/);

    assert.deepStrictEqual(app.accountChoices("").map(choice => choice.id), ["default", "a1"]);
    assert.deepStrictEqual(app.accountChoices("ANN").map(choice => choice.id), ["a1"]);

    // the delivered soon card goes on matching its head start, whoever's delivery it is
    const soon = seen.listeners["delivery_soon"];
    assert.strictEqual(soon({ minutes: 30 }, { minutes: 30 }), true);
    assert.strictEqual(soon({ minutes: 15 }, { minutes: 30 }), false);
  } finally {
    await stop(app);
  }
});

test('an action without an account fills the first cart, and one that names an account fills that one', async () => {
  const { app, seen } = await boot();

  try {
    const added: string[] = [];
    app.accountList().forEach(account => {
      account.utils.searchItem = async (term: string, callback: (result: string | Error) => void) => callback("s1");
      account.utils.addItemToCart = async (productId: string, callback: (result: string | Error) => void) => {
        added.push(account.id);
        callback("Bananas");
      };
    });

    const addProduct = seen.listeners["action:add_product"];
    // a flow from before there could be more accounts has no account argument at all
    await addProduct({ product: "bananas" }, {});
    await addProduct({ product: "bananas", account: { id: "a1", name: "Anne" } }, {});
    assert.deepStrictEqual(added, ["default", "a1"]);

    await assert.rejects(addProduct({ product: "bananas", account: { id: "gone", name: "Gone" } }, {}), /errors.account-gone/);

    // the condition reads the order of the account it names
    app.homey.settings.set("account.a1.order_status", "groceries_ordered");
    const ordered = seen.listeners["condition:groceries_ordered"];
    assert.strictEqual(await ordered({}, {}), false);
    assert.strictEqual(await ordered({ account: { id: "a1", name: "Anne" } }, {}), true);
  } finally {
    await stop(app);
  }
});

test('the main account keeps its token ids, and once there are two every title says whose it is', async () => {
  const { app, seen } = await boot();

  try {
    assert.strictEqual(seen.tokens["order_status"].title, "tokens.order.status (Stefan)");
    assert.strictEqual(seen.tokens["order_status_a1"].title, "tokens.order.status (Anne)");
    assert.strictEqual(seen.tokens["order_status_a1"].value, "groceries_delivered");
    assert.strictEqual(Object.keys(seen.tokens).length, 12);

    // with one account left, the titles go back to what they always were
    assert.strictEqual(await app.removeAccount("a1"), true);
    assert.deepStrictEqual(Object.keys(seen.tokens).sort(),
      ["order_deliverydate", "order_deliveryendwindow", "order_deliveryliveeta", "order_deliverystartwindow", "order_price", "order_status"]);
    assert.strictEqual(seen.tokens["order_status"].title, "tokens.order.status");
  } finally {
    await stop(app);
  }
});

test('a removed account is forgotten and polls no more', async () => {
  const { app, settings } = await boot();

  try {
    const anne = app.account("a1")!;
    await app.removeAccount("a1");

    assert.strictEqual(app.account("a1"), null);
    assert.ok(!Object.keys(settings).some(key => key.startsWith("account.a1.")));

    const cleared = anne._runningInterval;
    anne.changeInterval(60 * MINUTE);
    assert.strictEqual(anne._runningInterval, cleared, "no poll was started for it again");
  } finally {
    await stop(app);
  }
});

test('the widget answers about the account it was set up for, and says which that is', async () => {
  const { app, seen } = await boot();

  try {
    const homey = app.homey;
    assert.strictEqual((await widget.getState({ homey, query: { account: "a1" } })).account, "a1");
    assert.strictEqual((await widget.getState({ homey, query: {} })).account, "default");
    // one whose account has gone shows the main account, and says so
    assert.strictEqual((await widget.getState({ homey, query: { account: "gone" } })).account, "default");

    // what is announced to every widget says whose news it is
    const anne = app.account("a1")!;
    anne.utils.getOrderStatus = async () => placedOrder();
    await anne.pollOrder();
    assert.strictEqual(seen.realtime[seen.realtime.length - 1].account, "a1");
  } finally {
    await stop(app);
  }
});

test('the secret a phone sends says whose cart its barcode goes in', async () => {
  const { app, seen } = await boot();

  // Open Food Facts knows the product, without going out on the network
  mock.method(https, 'request', (options: any, onResponse: (res: any) => void) => {
    const req: any = new EventEmitter();
    req.end = () => {
      const res: any = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = () => { };
      onResponse(res);
      res.emit('data', JSON.stringify({ status: 1, product: { product_name: "Cola" } }));
      res.emit('end');
    };
    req.destroy = () => { };
    return req;
  });

  try {
    const homey = app.homey;
    const added: string[] = [];

    app.accountList().forEach(account => {
      account.utils.searchItem = async (term: string, callback: (result: string | Error) => void) => callback("s1");
      account.utils.addItemToCart = async (productId: string, callback: (result: string | Error) => void) => {
        added.push(account.id);
        callback("Cola 1,5 L");
      };
    });

    const stefans = (await api.getBarcodeSecret({ homey, body: {}, query: {} })).secret;
    const annes = (await api.getBarcodeSecret({ homey, body: {}, query: { account: "a1" } })).secret;
    assert.notStrictEqual(stefans, annes);

    await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret: annes }, query: {} });
    await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret: stefans }, query: {} });
    assert.deepStrictEqual(added, ["a1", "default"]);

    const scanned = seen.fired.filter(fired => fired.card == "barcode_webhook").map(fired => fired.tokens.account);
    assert.deepStrictEqual(scanned, ["Anne", "Stefan"]);

    await assert.rejects(api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret: "wrong" }, query: {} }),
      (err: any) => err.statusCode === 401);
  } finally {
    mock.restoreAll();
    await stop(app);
  }
});

test('the main account cannot be removed, and a removal has to name the account', async () => {
  const { app, settings } = await boot();

  try {
    const homey = app.homey;
    assert.strictEqual(await app.removeAccount("default"), false);

    for (const body of [{ account: "default" }, {}]) {
      await assert.rejects(api.removeAccount({ homey, body, query: {} }), (err: any) => err.statusCode === 400, JSON.stringify(body));
    }

    assert.deepStrictEqual(app.accountList().map(account => account.id), ["default", "a1"]);
    assert.strictEqual(settings["x-picnic-auth"], "token");
  } finally {
    await stop(app);
  }
});

test('a request whose account is not an id is refused, not sent to the main account', async () => {
  const { app } = await boot();

  try {
    const homey = app.homey;

    for (const account of [{}, 123, "", ["a1"], true]) {
      await assert.rejects(api.orderStatus({ homey, body: { account }, query: {} }), (err: any) => err.statusCode === 400, JSON.stringify(account));
    }

    // naming none is the main account, as every request was before
    assert.strictEqual(await api.orderStatus({ homey, body: {}, query: {} }), "groceries_delivered");
    await assert.rejects(api.orderStatus({ homey, body: {}, query: { account: "gone" } }), (err: any) => err.statusCode === 404);
  } finally {
    await stop(app);
  }
});

test('an additional account needs a name', async () => {
  const { app } = await boot();

  try {
    await assert.rejects(api.addAccount({ homey: app.homey, body: { name: "  " }, query: {} }), (err: any) => err.statusCode === 400);
    const entry: any = await api.addAccount({ homey: app.homey, body: { name: "Bas" }, query: {} });
    assert.match(entry.id, /^[0-9a-f]{8}$/);
    assert.strictEqual(entry.name, "Bas");
  } finally {
    await stop(app);
  }
});

test('a login still waiting on Picnic when its account is removed writes nothing back', async () => {
  const { app, settings, seen } = await boot();

  // Picnic answers the login only when the test says so
  var answer: () => void = () => { };
  mock.method(https, 'request', (options: any, onResponse: (res: any) => void) => {
    const req: any = new EventEmitter();
    req.write = () => { };
    req.end = () => {
      answer = () => {
        const res: any = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'x-picnic-auth': "late-token" };
        res.setEncoding = () => { };
        onResponse(res);
        res.emit('data', "{}");
        res.emit('end');
      };
    };
    return req;
  });

  try {
    const anne = app.account("a1")!;
    const login = anne.login("anne@example.com", "new-password", { requestedByUser: true });

    await app.removeAccount("a1");
    answer();
    await login;
    await settle();

    assert.deepStrictEqual(Object.keys(settings).filter(key => key.startsWith("account.a1.")), []);
    assert.deepStrictEqual(seen.fired, []);
  } finally {
    mock.restoreAll();
    await stop(app);
  }
});

test('signing out of the main account forgets its login and its order and keeps the account', async () => {
  const { app, settings, seen } = await boot();

  try {
    const homey = app.homey;
    Object.assign(settings, {
      "order_status": "delivery_announced",
      "order_price": 45.12,
      "delivery_eta_start": iso(60 * MINUTE),
      "delivery_eta_end": iso(80 * MINUTE),
      "delivery_id": "d1"
    });
    const secret = (await api.getBarcodeSecret({ homey, body: {}, query: {} })).secret;

    assert.strictEqual(await api.signOut({ homey, body: {}, query: {} }), "OK");

    for (const key of ["username", "password", "x-picnic-auth"]) assert.ok(!(key in settings), key);
    assert.strictEqual(settings["barcodeWebhookSecret"], secret);
    for (const key of ["order_status", "order_price", "delivery_eta_start", "delivery_eta_end", "delivery_id"]) assert.ok(!(key in settings), key);
    assert.deepStrictEqual(app.accountList().map(account => account.id), ["default", "a1"]);
    // Anne is still signed in
    assert.strictEqual(settings["account.a1.x-picnic-auth"], "another");
    assert.strictEqual((await widget.getState({ homey, query: {} })).state, "signed_out");

    // a restart finds no order to schedule triggers for
    app.account("default")!.start();
    await settle();
    assert.deepStrictEqual(seen.fired, []);
    assert.ok(!("order_status" in settings), "order_status");
  } finally {
    await stop(app);
  }
});

test('the log says which account by its id, never by its name or login', async () => {
  const { app, seen } = await boot();

  try {
    await app.renameAccount("a1", "anne@example.com");
    const anne = app.account("a1")!;
    anne.utils.getOrderStatus = async () => placedOrder();
    await anne.pollOrder();

    assert.ok(seen.logged.some(line => line.startsWith("[a1] ")), "a line about Anne's account");
    assert.ok(!seen.logged.some(line => line.indexOf("anne") != -1), "no name or login in the log");
    assert.deepStrictEqual(app.accountChoices(""), [{ id: "default", name: "Stefan" }, { id: "a1", name: "anne@example.com" }]);
  } finally {
    await stop(app);
  }
});
