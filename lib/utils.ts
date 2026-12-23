import https from 'https'
import BaseClass, { type PicnicHomey } from './baseclass'
import { parseAddProductResponse } from './cartresponse'
import { parseSearchResponse } from './searchresponse'
import { PICNIC_AGENT, PICNIC_DID } from './picnicheaders'
import { toError } from './errors'
import { refusal } from './refusal'
import type { SettingsStore } from './accounts'

export { UNAUTHORIZED, SECOND_FACTOR_REQUIRED, NOT_LOGGED_IN } from './refusal'
import { NOT_LOGGED_IN } from './refusal'

export default class Utils extends BaseClass {
  // the settings of the account these requests are made for, which are the
  // app's own when it is not told otherwise
  declare settings: SettingsStore;

  constructor({ homey, settings }: { homey: PicnicHomey, settings?: SettingsStore }) {
    super();
    this.homey = homey;
    this.settings = settings || homey.settings;
  }

  getOrderStatus(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.homey.app.debug("Building request")

      var options = {
        hostname: this.settings.get("url"),
        path: '/api/15/deliveries/summary',
        port: 443,
        method: 'POST',
        timeout: 5000,
        headers: {
          "User-Agent": "okhttp/3.9.0",
          "Content-Type": "application/json; charset=UTF-8",
          "x-picnic-auth": this.settings.get("x-picnic-auth"),
          "x-picnic-did": PICNIC_DID,
          "x-picnic-agent": PICNIC_AGENT
        }
      }

      var req = https.request(options, (res) => {

        var content = "";

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          content += chunk
        });

        res.on('end', () => {
          const refused = refusal(res.statusCode, content, "the order");
          if (refused !== null) return reject(refused);

          resolve(content)
        });
      }).on('error', (e) => {
        // without rejecting, a failed request left the poll hanging and said
        // nothing about it, so a connectivity problem looked like a quiet app
        reject(toError(e, "Retrieving the order from " + options.hostname + " failed"));
      });

      req.on('timeout', () => {
        // a socket timeout does not end the request by itself
        req.destroy(new Error("Picnic did not answer within " + options.timeout + "ms"));
      });

      req.write('["CURRENT"]');
      req.end();
    });
  }

  // The cart behind the "in your cart" side of the widget. Asked for on the
  // widget's behalf rather than on a timer, so it is deliberately quiet: a
  // refusal or a cart that cannot be read is answered with nothing to show
  // rather than with a failure the poll would have to deal with.
  getCart(): Promise<string> {
    return this._get('/api/15/cart', "the cart");
  }

  // One delivery in full, which is where Picnic says when it actually arrived
  // and what came back in deposit. The summary the poll reads carries neither.
  getDelivery(deliveryId: string): Promise<string> {
    return this._get('/api/15/deliveries/' + encodeURIComponent(deliveryId), "the delivery");
  }

  // Where the van is: Picnic's live window and whether the route is being
  // driven. Answered with an empty body until a van has been assigned, which
  // lib/positionresponse.ts reads as "nothing to say yet".
  getDeliveryPosition(deliveryId: string): Promise<string> {
    return this._get('/api/15/deliveries/' + encodeURIComponent(deliveryId) + '/position', "the delivery position");
  }

  // The payments taken from the account, newest first. None of them says
  // which delivery it was for: that takes asking about each one.
  getWalletTransactions(): Promise<string> {
    return this._request('POST', '/api/15/wallet/transactions', "the payments", '{"page_number":1}');
  }

  // One payment, with the delivery it was for and what was refunded on it.
  getWalletTransaction(transactionId: string): Promise<string> {
    return this._get('/api/15/wallet/transactions/' + encodeURIComponent(transactionId), "the payment");
  }

  _get(path: string, subject: string): Promise<string> {
    return this._request('GET', path, subject, null);
  }

  _request(method: string, path: string, subject: string, body: string | null): Promise<string> {
    return new Promise((resolve, reject) => {
      var options = {
        hostname: this.settings.get("url"),
        path: path,
        port: 443,
        method: method,
        timeout: 5000,
        headers: {
          "User-Agent": "okhttp/3.9.0",
          "Content-Type": "application/json; charset=UTF-8",
          "x-picnic-auth": this.settings.get("x-picnic-auth"),
          "x-picnic-did": PICNIC_DID,
          "x-picnic-agent": PICNIC_AGENT
        }
      }

      var req = https.request(options, (res) => {
        var content = "";

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          content += chunk
        });

        res.on('end', () => {
          // the same errors the order poll reacts to, so a token that went
          // stale while a dashboard was open is noticed the same way
          const refused = refusal(res.statusCode, content, subject);
          if (refused !== null) return reject(refused);

          resolve(content)
        });
      }).on('error', (e) => {
        reject(toError(e, "Retrieving " + subject + " from " + options.hostname + " failed"));
      });

      req.on('timeout', () => {
        req.destroy(new Error("Picnic did not answer the request for " + subject + " within " + options.timeout + "ms"));
      });

      if (body !== null) req.write(body);
      req.end();
    });
  }

  async searchItem(data: string, callback: (productId: string | Error) => void) {
    this.homey.app.debug("Searching product in the store")
    // without a session Node refuses the empty header by throwing, which in
    // an async function would only reject a promise nobody waits on, and the
    // callback would never be called
    if (!this.settings.get("x-picnic-auth")) {
      return callback(new Error(NOT_LOGGED_IN));
    }
    var options = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/pages/search-page-results?search_term=' + encodeURIComponent(data.split(' ').join('+')),
      method: 'GET',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Accept": "application/json; charset=UTF-8",
        "x-picnic-auth": this.settings.get("x-picnic-auth"),
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }
    this.homey.app.debug("* Searching items to cart")
    this.homey.app.debug("Searching " + options["path"])
    var body = ""
    var self = this;

    var req: ReturnType<typeof https.request>;
    try {
      req = https.request(options, function (res) {

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk
        });

        res.on('end', function () {
          self.homey.app.debug("Search answered " + res.statusCode + " with " + body.length + " characters")
          const outcome = parseSearchResponse(body);
          if (outcome.productId === undefined) {
            self.homey.app.debug("No product found for '" + data + "': " + outcome.reason)
            return callback(new Error("Couldn't find item"));
          }
          self.homey.app.debug("Found product " + outcome.productId + " for '" + data + "'")
          return callback(outcome.productId);
        });
      }).on('error', (e) => {
        self.homey.app.debug("ERROR: " + e.message)
        return callback(new Error("Couldn't find item"));
      });
    } catch (exception) {
      this.homey.app.debug("ERROR: the search could not be sent: " + toError(exception).message)
      return callback(new Error("Couldn't find item"));
    }
    // a Picnic that stops answering is given up on, rather than waited on forever
    req.on('timeout', () => req.destroy(new Error("Picnic did not answer the search within " + options.timeout + "ms")));
    req.end();
  }

  async addItemLock() {
    return new Promise<void>(resolve => {
      const intervalId = setInterval(() => {
        if (!this.settings.get("additemLock")) {
          clearInterval(intervalId);
          resolve();
        } else {
          this.homey.app.debug("Sleeping because of itemLock");
        }
      }, 1000);
    });
  }

  async addItemToCart(productId: string, callback: (result: string | Error) => void) {

    // see searchItem: without a session the request would throw, here with
    // the lock taken
    if (!this.settings.get("x-picnic-auth")) {
      return callback(new Error(NOT_LOGGED_IN));
    }

    await this.addItemLock();

    this.settings.set("additemLock", true)
    var json_data = '{"count":1,"product_id":"' + productId + '"}'
    this.homey.app.debug("* Adding items to cart")
    this.homey.app.debug("Sending json:")
    this.homey.app.debug(json_data)
    var options = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/cart/add_product',
      method: 'POST',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Content-Type": "application/json; charset=UTF-8",
        "x-picnic-auth": this.settings.get("x-picnic-auth"),
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }

    var body = ""
    var req: ReturnType<typeof https.request>;
    try {
      req = https.request(options, (res) => {

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk
        });

        res.on('end', () => {
          this.settings.set("additemLock", false)
          this.homey.app.debug("Received server response")

          const outcome = parseAddProductResponse(body, productId);

          if (outcome["name"] !== undefined) {
            return callback(outcome["name"]);
          }

          this.homey.app.debug("Adding the product did not work: " + outcome["error"]
            + (outcome["code"] ? ", error code " + outcome["code"] : "")
            + (outcome["reason"] ? ", " + outcome["reason"] : ""))
          this.homey.app.debug("Raw response: " + body)

          return callback(new Error(outcome["error"]));
        });
      }).on('error', (e) => {
        // the lock is released when a response arrives, so a request that never
        // gets one has to release it here or every later add product action
        // waits on a lock nothing will ever open
        this.settings.set("additemLock", false)
        this.homey.app.debug("Adding the product failed: " + e.message)
        callback(new Error("Couldn't add item"));
      });
    } catch (exception) {
      this.settings.set("additemLock", false)
      this.homey.app.debug("Adding the product could not be sent: " + toError(exception).message)
      return callback(new Error("Couldn't add item"));
    }
    // destroying it ends in the error handler above, which releases the lock
    req.on('timeout', () => req.destroy(new Error("Picnic did not answer adding the product within " + options.timeout + "ms")));
    req.write(json_data);
    req.end();
  }
}
