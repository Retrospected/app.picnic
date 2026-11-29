# Picnic app for Homey

Connect Picnic with Homey.

Add individual items or multiple items based on a recipy to your shopping cart. Or trigger flows based on the different states of your order.

## Instructions

After installing the app, login using your Picnic account via the app settings. Here you can also add your favorite recipes.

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
- Your groceries have been delivered, with tokens:
  - eta date
  - eta begin and eta end of the timeframe the delivery was expected in
  - delivery time, the moment the groceries were actually delivered. Picnic usually drops a finished delivery from its response without saying when it arrived, in which case this is the moment the app noticed
- A barcode has been scanned, with the barcode, whether its product was added and which product that was as tokens. It fires when a barcode has reached the app's `/barcode` route and the app has tried to add its product, see [Adding products by barcode](#adding-products-by-barcode)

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
  Four hours later the delivery makes way for whatever is in your cart by then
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

Picnic has no way to search by barcode, so the app asks
[Open Food Facts](https://world.openfoodfacts.org) what the barcode (EAN) is,
and searches Picnic for that product's name. The first product Picnic returns
goes into your cart. When Open Food Facts does not know the barcode, or Picnic
finds nothing for the name, the barcode fails and nothing is added: searching
for the brand instead would let Picnic pick any product of that brand, which is
very likely the wrong one. Each barcode costs one call to Open Food Facts and
one search at Picnic.

There are three ways in:

- **The settings page** has a field to type a barcode in, which is also the
  quickest way to see whether a barcode is found at all.
- **The flow card** "Add product with barcode …" takes the barcode as
  an argument, for a barcode that comes from somewhere in a flow. When the
  product cannot be added, the card fails and the flow says why.
- **The `/barcode` route** is for scanning with a phone. It adds the product to
  your cart, answers with what it added, and then fires the "Barcode scanned"
  trigger, with whether it worked and what went in, so a flow can do something
  else with it, like sending a notification. A flow on that trigger should not
  add the product again: the route already did.

A barcode is 8 to 14 digits; anything else is refused before Open Food Facts
is asked.

### Scanning with your phone

The phone scans the barcode and sends it to your Homey, with the app's secret:

```
POST <your Homey>/api/app/app.picnic/barcode
Content-Type: application/json

{"barcode": "5449000000996", "secret": "<secret from the app settings>"}
```

and gets back `{"success": true, "productName": "…", "barcode": "…"}`, or
`{"success": false, "error": "…"}` saying why it was not added.

**The secret** is on the app's settings page, under "Scan with your phone",
with a button to copy it. The app makes it the first time the page is opened.
The route is public, so the phone needs no Homey API key, which would be able
to control your whole home; the secret can do nothing but put groceries in the
cart. A request without it, or with an old one, is refused. "Generate new"
makes a new secret and the old one stops working, for when a phone is lost or
the shortcut was shared. Homey does not pass request headers on to the app, so
the secret goes in the body rather than in an `Authorization` header (`?secret=`
in the query works too, but a URL is more likely to end up in a log). The route
answers at most 10 requests per 5 seconds, since the cloud address can be
reached from anywhere.

**Your Homey** at home, on your own Wi-Fi, is
`https://<IP address with dashes>.homey.homeylocal.com`, for example
`https://192-168-1-20.homey.homeylocal.com` for a Homey at 192.168.1.20. That
name points at the IP address in it and Homey has a certificate for it, so the
request is encrypted and still never leaves your network. Some routers refuse
names that point into your own network (DNS rebinding protection); then
`http://<IP address of your Homey>` works as well, but the secret goes over
your Wi-Fi unencrypted. To scan anywhere else, use
`https://<cloud id>.connect.athom.com`, with the `cloudId` that
[tools.developer.homey.app/tools/system](https://tools.developer.homey.app/tools/system)
shows for your Homey.

#### iPhone and iPad: Shortcuts

In the Shortcuts app, make a new shortcut with these actions, in this order:

1. **Scan QR or Barcode**
2. **Get Contents of URL**, with the URL above, and under the arrow:
   - Method: **POST**
   - Request Body: **JSON**, with a **Text** field named `barcode`, and as its
     value the **QR/Barcode** variable from the first action, and a **Text**
     field named `secret` with the secret from the app settings
3. **Show Result**, with the **Contents of URL** of the second action, to see
   what was added. Leave it out if you do not want to see anything.

On an iPhone with an Action button, Settings → Action Button → Shortcut
runs it from the button: hold it, scan, done.

#### Android: HTTP Shortcuts

Android has nothing like Shortcuts built in. The free
[HTTP Shortcuts](https://http-shortcuts.rmy.ch) app does the same. It leaves
the scanning to a barcode app, so install QR Droid, Barcode Scanner or Binary
Eye next to it.

1. Under Global Variables, in the menu of the main screen, add a **Static
   Variable** named `barcode`.
2. Add a **Regular Shortcut** with:
   - Method **POST** and the URL above
   - Request Body: **Custom Text**, content type `application/json`, and
     `{"barcode": "{{barcode}}", "secret": "<secret>"}` as the text, with
     `{{barcode}}` inserted through the variable button and the secret from
     the app settings pasted in place of `<secret>`
   - Under Scripting, *Run before execution*:
     ```js
     const code = scanBarcode();
     if (!code) { abort(); }
     setVariable('barcode', code);
     ```
3. Under Response Handling, choose to show the response, to see what was
   added.

A shortcut on the home screen then scans and sends in one tap. These Android
steps have not been tried on a phone yet.

## Global Tokens
The following order specific global tokens are available:

- Order status
- Order costs
- Delivery status
- Start of the delivery window
- End of the delivery window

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
