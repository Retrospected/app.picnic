# Picnic app for Homey

Connect Picnic with Homey.

Add individual items or multiple items based on a recipy to your shopping cart. Or trigger flows based on the different states of your order.

## Instructions

After installing the app, login using your Picnic account via the app settings. Here you can also add your favorite recipes.

### More than one account

The account you sign in with on the settings page is the main account. A household where everyone orders on their own Picnic account, or a Dutch and a German one, can add more under "Additional accounts" on the same page. Each one signs in, polls and is followed on its own, and gets its own secret for scanning barcodes with a phone: the secret a phone sends decides whose cart the product goes in.

Every trigger fires for every account and hands the flow the account's name in the Account token, so a flow can tell the accounts apart. The actions and the "Groceries have been ordered" condition have an optional account to choose; left empty, they are about the main account, which is what every flow built before there could be more accounts does. The dashboard widget has a "Picnic account" setting; one without it shows the main account.

The main account keeps its login, its settings and the ids of its tokens, so updating changes nothing for anyone with one account. It cannot be removed, since every card that names no account is about it; "Sign out" forgets its login and its order status and keeps the account. Additional accounts can be renamed and removed.

## Flow Triggers
Polling the status of your Picnic account and providing trigger flowcards based on the following events:

- Groceries have been ordered, with tokens:
  - price (in euro)
  - eta date
  - eta begin, returning the begin of the 60 minutes delivery timeframe
  - eta end, returning the end of the 60 minutes delivery timeframe
- Delivery time has been announced (Picnic published the 20min delivery timeframe, usually several hours before the delivery itself), with tokens:
  - eta date
  - eta begin, returning the begin of the 20 minutes delivery timeframe
  - eta end, returning the end of the 20 minutes delivery timeframe
- Your groceries will be delivered soon, a configurable number of minutes (30 by default) before the delivery timeframe starts, with the same tokens
- Start of the time frame when the delivery is announced, with the same tokens
- End of the time frame when the delivery is announced, with the same tokens
- Driver is on the way, once per delivery, as soon as Picnic reports that the route has started, with the same tokens and the live arrival time
- Driver arrives in a configurable number of minutes (5 by default), once per delivery, counted back from Picnic's live arrival time rather than from the announced window. When the driver is already closer than that by the time Picnic first says so, it fires right away. It has the live arrival time and the minutes that are left as tokens as well
- Your groceries have been delivered, with tokens:
  - eta date
  - eta begin and eta end of the timeframe the delivery was expected in
  - delivery time, the moment the groceries were actually delivered. Picnic usually drops a finished delivery from its response without saying when it arrived, in which case this is the moment the app noticed
- A barcode has been scanned, with the barcode, whether its product was added and which product that was as tokens. It fires when a barcode has reached the app's `/barcode` route and the app has tried to add its product, see [Adding products by barcode](#adding-products-by-barcode)

With more than one order open, the app follows the one that is delivered first, and moves on to the next once that has been delivered. "Groceries have been ordered" fires when an order is placed, also for one that has to wait its turn.

From three hours before the window until the delivery, the app asks Picnic every minute where the van is. When a flow uses "Driver arrives in", it asks every ten seconds during the window, or once the driver is within ten minutes.

## Dashboard Widget
A "Delivery" widget for Homey Dashboards, which shows the one thing a screen on
the wall is good at telling you: when the groceries turn up.

- An order that has been placed is a pending order, "Lopende bestelling" as
  Picnic calls it: it shows the day and the slot Picnic will deliver in,
  counting down towards it, and once Picnic announces the twenty minute
  delivery window, towards that
- Once the van is on the road, and only then, it says the groceries are on
  their way, counting down to Picnic's live window, with a bar that fills from
  the moment the van left until the end of that window
- During the window it says the groceries are arriving, after it that Picnic is
  running late and by how much, and afterwards the time they were delivered.
  Four hours later the delivery makes way for whatever is in your cart by then,
  or for the next order when there is one. That order takes over sooner when its
  window, or the deadline to add to it, is less than four hours away
- Once Picnic has counted what went back with the driver, the delivered order
  says what came back in deposit, and in what
- The amount of the order is shown alongside it, which can be turned off in the
  widget's settings. Once Picnic has settled a delivery, the amount is what was
  taken from your account: the order less refunds and the deposit that went back
- While an order can still be added to, the widget says until when. In the last
  hour before it closes that becomes a countdown in minutes. Picnic closes an
  order at 13:00 the day before a morning delivery and at 23:00 the day before
  a later one, which the app works out for itself when Picnic does not say
- Anything in your cart while an order is open still has to be added to that
  order, so the widget says how much that is and how long is left to do it
- With nothing ordered at all, the widget shows what is in your cart and how
  many products that is, and leads with how much is missing when that is
  below the minimum order value, since nothing can be ordered until it is
- It says your cart is still to order, and which delivery moment it is set
  to, or asks you to pick one: until you do, nothing is held for you. Once one
  is picked, the deadline to order by is what the widget leads with, counted
  down in minutes over the last hour
- With nothing planned, and with a cart that has no slot, it says when
  something could be delivered: how many of the next day's slots are still
  open, and the window of the first of those. A slot you picked while your
  basket is still empty is shown instead, with the deadline to order by
- A late delivery says how many minutes late it is
- When the app has not been able to reach Picnic in over a day, the widget says
  so and when it last heard, rather than passing off what it knew as news
- Tapping it opens Picnic
- It has Picnic asked for the latest when it opens and when it comes back into
  view, so a cart filled in Picnic's app shows within seconds. Picnic is asked
  at most once every half minute however often that happens, and otherwise
  every five minutes while a dashboard shows the widget

Picnic's mark sits at the top left of every tile, the state's icon and name
next to it, and each colour means one thing: red is Picnic and a cart still to
order, ochre a deadline within the hour, green an order in hand or delivered.

Nothing on the widget is ever counted down in seconds: a dashboard is read in
passing, and the minute it arrives in is as precise as that reading gets.

The widget needs Homey firmware v12.3.0 or newer, which is what the SDK
documentation requires of an app containing a widget. What is still left to
verify about it is written down in [VERIFICATION.md](VERIFICATION.md), and
what is known about the Picnic calls behind it in
[docs/picnic-api.md](docs/picnic-api.md).

## Flow Actions
- Adding a product to your basket based on the name of the product passed as an argument.
- Adding a product to your basket based on its barcode, see [Adding products by barcode](#adding-products-by-barcode).
- Adding products based on a recipe as configured via the settings page.
- Adding products based on a randomly picked recipe.

## Adding products by barcode

Picnic cannot search by barcode, so the app looks the barcode up in
[Open Food Facts](https://world.openfoodfacts.org) and searches Picnic for that
product's name. The first result goes into your cart.

- A barcode is 8 to 14 digits; anything else is refused straight away.
- When Open Food Facts does not know the barcode, or Picnic finds nothing for
  the name, nothing is added. Searching for the brand instead would let Picnic
  pick any product of that brand, very likely the wrong one.
- Each barcode costs one call to Open Food Facts and one search at Picnic.

| Way in | For | When it does not work |
| --- | --- | --- |
| **Settings page** | Typing a barcode in; the quickest way to see whether it is found | Says why |
| **Flow card** "Add product with barcode …" | A barcode from somewhere in a flow | The card fails, and the flow says why |
| **`/barcode` route** | Scanning with a phone, see below | Answers why |

After the route has tried to add the product, it fires the **Barcode scanned**
trigger, with `barcode`, `success` and `product` as tokens, so a flow can for
instance send a notification. Such a flow should not add the product again:
the route already did.

### Scanning with your phone

The phone sends the barcode and the app's secret to your Homey:

```
POST <your Homey>/api/app/app.picnic/barcode
Content-Type: application/json

{"barcode": "5449000000996", "secret": "<secret from the app settings>"}
```

Every answer has a line for the phone to show, in your Homey's language. The
steps below show it after each scan:

| Result | Status | Line to show |
| --- | --- | --- |
| Added | 200 | `message`: "✓ Added to your Picnic cart: …" |
| Not added | 200 | `message`: "✗ Not added: Open Food Facts does not know this barcode…" |
| Refused (wrong secret, too many scans) | 401, 429 | `error`: "✗ Not added: the secret is wrong…" |

The answer also has `success`, `productName` and `error`. Send the barcode as
text: as a number it loses its leading zeros, and is refused.

**The secret** is on the settings page under "Scan with your phone", with a
button to copy it.

- It can do nothing but put groceries in the cart. The route is public, so the
  phone does not need a Homey API key, which could control your whole home.
- A shortcut you share or export carries the secret with it. "Generate new"
  replaces the secret and the old one stops working, for when a phone is lost,
  a shortcut was shared, or the secret went over a network you do not trust.
  A request without the current secret is refused (401).
- It goes in the body: Homey does not pass request headers on to the app, and
  a secret in the URL (`?secret=`) is not accepted, since URLs end up in logs.
- Phones that have the secret get at most 10 requests per 5 seconds (then
  429). Requests without it are refused before they count, so they cannot
  use that up.

**Your Homey** is one of these:

| Where | Address | |
| --- | --- | --- |
| At home | `https://<IP with dashes>.homey.homeylocal.com`, e.g. `https://192-168-1-20.homey.homeylocal.com` for 192.168.1.20 | Encrypted, and never leaves your network |
| At home, fallback | `http://<IP of your Homey>` | For routers that block names pointing into your own network (DNS rebinding protection). The secret goes over your Wi-Fi unencrypted, so on a network you do not trust use the cloud address instead, or generate a new secret afterwards |
| Anywhere else | `https://<cloud id>.connect.athom.com` | The `cloudId` is on [tools.developer.homey.app/tools/system](https://tools.developer.homey.app/tools/system) |

#### iPhone and iPad: Shortcuts

Make a new shortcut in the Shortcuts app with these actions:

1. **Scan QR or Barcode**
2. **Get Contents of URL** with the URL above. Under the arrow:
   - Method: **POST**
   - Request Body: **JSON**, with two **Text** fields: `barcode` set to the
     **QR/Barcode** variable, and `secret` set to the secret
3. **Get Dictionary Value** for `message` in **Contents of URL**, and a second
   one for `error`
4. **Show Notification** with both values as its text (one is always empty),
   or **Show Alert** to keep it on screen until you tap it

With an Action button, Settings → Action Button → Shortcut runs it from the
button: hold it, scan, done.

#### Android: HTTP Shortcuts

Android has nothing like Shortcuts built in; the free
[HTTP Shortcuts](https://http-shortcuts.rmy.ch) app does the same, with a
barcode app next to it for the scanning (QR Droid, Barcode Scanner or Binary
Eye). These steps have not been tried on a phone yet.

1. Under Global Variables (menu of the main screen), add a **Static Variable**
   named `barcode`.
2. Add a **Regular Shortcut**:
   - Method **POST** and the URL above
   - Request Body: **Custom Text**, type `application/json`:
     `{"barcode": "{{barcode}}", "secret": "<secret>"}`, with `{{barcode}}`
     inserted through the variable button and the secret pasted in
   - Scripting, *Run before execution*:
     ```js
     const code = scanBarcode();
     if (!code) { abort(); }
     setVariable('barcode', code);
     ```
   - Scripting, *Run on success* (popup when added, dialog when not):
     ```js
     const result = JSON.parse(response.body);
     if (result.success) { showToast(result.message); } else { showDialog(result.message, 'Picnic'); }
     ```
   - Scripting, *Run on failure* (refused, or no answer from Homey):
     ```js
     let text = networkError || 'Homey did not answer';
     try { text = JSON.parse(response.body).error || text; } catch (e) {}
     showDialog(text, 'Picnic');
     ```
3. Under Response Handling, choose not to show the response: the scripts do.

A shortcut on the home screen then scans and sends in one tap.

## Global Tokens
The following order specific global tokens are available:

- Order status
- Order costs
- Delivery status
- Start of the delivery window
- End of the delivery window
- Live arrival time of the driver: when Picnic expects the driver now, for example 12:01. It is filled from the moment the driver has started the route until the groceries are delivered, and empty the rest of the time, so a flow that can run at any moment should allow for that. It is brought up to date every minute, and can still move by quite a bit early in the route

Every account has its own set. Once there is more than one account, each token's title says which account it belongs to.

## Developing

Install the Homey CLI once, and log in to the Homey you want to develop
against:

```
npm install -g homey
homey login
```

Then, from a clone of this repository:

```
make run
```

That is the whole thing. It installs the app's dependencies if they are not
there and starts the app on your Homey, which runs until you stop it. `make` on
its own lists the rest:

| | |
| --- | --- |
| `make run` | Run the app on your Homey, until you stop it |
| `make run-clean` | Run it after deleting the stored data. See the warning below |
| `make install` | Install the app on your Homey, where it stays after the CLI is closed |
| `make test` | The unit tests, which need no Homey and no Picnic account |
| `make typecheck` | Check the types of the app, the tests and the scripts |
| `make build` | Compile the app into `.homeybuild`, which `make run` and `make install` do by themselves |
| `make lint` | Check every file against [.editorconfig](.editorconfig) |
| `make validate` | Validates the app the way the App Store does, without the CLI and without a Homey |
| `make compose` | Regenerate `app.json` from `.homeycompose` and the widgets |
| `make validate-cli` | The same validation, through the Homey CLI |
| `make gallery` | See the widget in every state in a browser. More on this below |
| `make previews` | Redraw the widget's preview images for the App Store |

Every one of those has an npm script that does the same, so without `make` on
your machine, Windows most likely, they are `npm start`,
`npm run start:clean`, `npm run install:homey`, `npm test`,
`npm run typecheck`, `npm run build`, `npm run lint`, `npm run validate`,
`npm run compose`, `npm run validate:cli`, `npm run gallery` and
`npm run previews`. Nothing here needs anything but Node and what
`npm install` puts next to it, either way.

The app is written in TypeScript, and Homey runs JavaScript. The Homey CLI
sees `typescript` among the dependencies and runs `npm run build` before it
hands the app over, which compiles `app.ts`, `api.ts`, `lib/` and the widget's
`api.ts` into `.homeybuild/` as CommonJS, next to everything else the app
ships with. What it compiles is listed in `tsconfig.build.json`; `tsconfig.json`
covers the tests and the scripts as well, for `make typecheck` and your editor,
and CI checks the lot on every pull request. The tests and the scripts never
need compiling: they run straight from their TypeScript through
[tsx](https://tsx.is). The widget's page and the settings page are what a
browser runs as they are, and stay JavaScript.

**`--clean` costs you your login.** It deletes the app's stored data, and this
app keeps your Picnic credentials, its session and the order it is following
there. After it you have to sign in again on the app's settings page, and
Picnic sends a new SMS code to do it. Use plain `make run` unless starting from
nothing is the point.

Neither `make` nor `npm` will let you get as far as the error a fresh clone
used to start with, which is the Homey CLI finding no dependencies to build
with and saying so in terms of npm:

```
✖ Command failed: npm ls --parseable --all --only=prod
npm error missing: md5@^2.2.1, required by app.picnic@3.7.0
```

If you do meet it, `npm install` is the whole fix.

`homey app run` regenerates `app.json` itself before it starts, so if `git
status` shows `app.json` changed after a run, the committed one was out of date
and the new one should be committed with your change.

While the app is running, the files under `widgets/delivery/public/` are served
straight from this folder. Editing the widget and reloading it on the dashboard
shows the change without restarting the app.

The widget can also be looked at without a Homey, in every state at once:

```bash
make gallery
```

serves a page with the widget's own code fed each of the states in
`test/support/widgetstates.ts`, in both widths and both themes and either
language; edit the widget or the states and reload. Those same states go
through the widget in the tests, so a state that renders wrong is caught
there first. `make previews` redraws the two preview images in
`widgets/delivery/` from `scripts/previews.ts`. That one needs `rsvg-convert`,
which comes with librsvg: `brew install librsvg` on macOS, `apt install
librsvg2-bin` on Debian or Ubuntu, `choco install rsvg-convert` on Windows.

## Test versions

Every merge to `master` that changes the app is published to Homey as its Test
version by [deploy-test.yml](.github/workflows/deploy-test.yml), once the tests
and validation pass. The version bump follows the pull request title as a
conventional commit: `feat!:` is major, `feat:` minor, anything else a patch.
The title also becomes the changelog entry, and the workflow commits both to
`master`. Merges that only touch files in [.homeyignore](.homeyignore) publish
nothing. Going Live is still done in the
[Homey Developer Tools](https://tools.developer.homey.app).

## Formatting

[.editorconfig](.editorconfig) holds the formatting this repository agrees on:
LF line endings, a final newline, no trailing whitespace, two spaces to indent.
Most editors read it as they are, the rest have an
[EditorConfig plugin](https://editorconfig.org/#download), and nothing about it
is tied to a particular editor or operating system. `make lint` checks the same
rules with
[editorconfig-checker](https://github.com/editorconfig-checker/editorconfig-checker),
which reads `.editorconfig` itself so nothing is written down twice, and CI
runs it on every pull request, so a file that was written somewhere without the
plugin is caught rather than argued about. `.editorconfig-checker.json` holds
the one thing `.editorconfig` cannot say: the indent width is not enforced,
since the checker reads a continuation line as indentation and this code aligns
them by hand. The third party files in `settings/` are left alone by the
`unset` block at the bottom of `.editorconfig`.

Line endings are settled twice over: `.gitattributes` checks every text file
out as LF on every platform, Windows included, so the same bytes are in every
working tree.

## Changelog

Every release and what changed in it is in [CHANGELOG.md](CHANGELOG.md).

## Donate
Feel free to donate if you like the app :-)

[![Paypal donate][pp-donate-image]][pp-donate-link]

[pp-donate-link]: https://www.paypal.com/cgi-bin/webscr?cmd=_s-xclick&hosted_button_id=SGUF7AJYAF83C
[pp-donate-image]: https://www.paypalobjects.com/en_US/i/btn/btn_donateCC_LG.gif
