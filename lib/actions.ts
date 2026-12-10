import BaseClass, { type PicnicHomey } from './baseclass';
import { addProductByBarcode } from './barcode';
import type Account from './account';

// A recipe as the settings page stores it: a name, and what to search for.
interface Recipe {
  name: string;
  ingredients: string[];
}

// The flow cards' arguments, as Homey hands them over.
type Args = Record<string, any>;

export default class Actions extends BaseClass {

  constructor({homey}: { homey: PicnicHomey }) {
    super();
    this.homey = homey;
  }

  async onInit() {
    this.homey.app.debug("INIT Actions")

    // Every action comes twice: as it always was, about the account that was
    // there before there could be more, and with "account_" in front, which
    // asks which account's cart it goes in.
    const accountOf = (args: Args) => this.homey.app.accountFor(args["account"]);
    const theAccount = () => {
      const account = this.homey.app.account();
      if (!account) throw new Error(this.homey.__('errors.account-gone'));
      return account;
    };

    const addProduct = async (account: Account, args: Args) => {
      var product = args["product"]
      this.homey.app.debug("Running action add_product with args: "+product)

      account.utils.searchItem(product, (productId) => {
          if ( productId instanceof Error ) { return false; }
          account.utils.addItemToCart(productId, function(result) {
            if ( result instanceof Error ) {
              return false;
            }
            else {
              return true;
            }
          });
      });
    };

    this.homey.flow.getActionCard('add_product').registerRunListener(async (args) => addProduct(theAccount(), args));
    this._withAccount('account_add_product').registerRunListener(async (args) => addProduct(accountOf(args), args));

    const addBarcode = async (account: Account, args: Args) => {
      const barcode = String(args["barcode"] ?? "").trim()
      this.homey.app.debug("Running action add_product_barcode with args: "+barcode)

      // a card that answers false still counts as done: throwing is what
      // makes the flow show it failed, and why
      const result = await addProductByBarcode(account.utils, barcode);
      if (!result.success) {
        this.homey.app.debug("Adding by barcode did not work: " + result.error)
        throw new Error(result.error);
      }
      return true;
    };

    this.homey.flow.getActionCard('add_product_barcode').registerRunListener(async (args) => addBarcode(theAccount(), args));
    this._withAccount('account_add_product_barcode').registerRunListener(async (args) => addBarcode(accountOf(args), args));

    const addRecipe = async (account: Account, args: Args) => {
      for (var i = 0; i < this.homey.settings.get("recipies").length; i++) {
          if (this.homey.settings.get("recipies")[i]["name"] === args["recipy"]["name"] ) {
            return this._addIngredients(account, this.homey.settings.get("recipies")[i]["ingredients"]);
          }
      }
    };

    const recipeChoices = () => {
      var recipies: Recipe[] = []
      this.homey.settings.get("recipies").forEach((item: Recipe, index: number) => {
        var recipy = {} as Recipe
        recipy["name"] = this.homey.settings.get("recipies")[index]["name"];
        recipy["ingredients"] = this.homey.settings.get("recipies")[index]["ingredients"];
        recipies.push(recipy);
      })
      return Promise.resolve(recipies);
    };

    this.homey.flow.getActionCard('add_recipy')
    .registerRunListener(async (args) => addRecipe(theAccount(), args))
    .getArgument('recipy')
    .registerAutocompleteListener(recipeChoices);

    this._withAccount('account_add_recipy')
    .registerRunListener(async (args) => addRecipe(accountOf(args), args))
    .getArgument('recipy')
    .registerAutocompleteListener(recipeChoices);

    const addRandomRecipe = async (account: Account) => {
      var recipies: Recipe[] | null | undefined = this.homey.settings.get("recipies");
      if (recipies === undefined || recipies === null || recipies.length < 1) {
        return Promise.resolve(false);
      }

      var randomRecipy = recipies[Math.floor(Math.random()*recipies.length)];
      this.homey.app.debug("Grabbing random recipy: "+randomRecipy["name"])

      return this._addIngredients(account, randomRecipy["ingredients"]);
    };

    this.homey.flow.getActionCard('add_random_recipy').registerRunListener(async () => addRandomRecipe(theAccount()));
    this._withAccount('account_add_random_recipy').registerRunListener(async (args) => addRandomRecipe(accountOf(args)));
  }

  // An action card that asks which account, which is offered every account.
  _withAccount(id: string) {
    const card = this.homey.flow.getActionCard(id);
    card.registerArgumentAutocompleteListener('account', query => this.homey.app.accountChoices(query, false));
    return card;
  }

  // Puts what a recipe needs in the account's cart.
  _addIngredients(account: Account, ingredients: string[]) {
    let recept = ingredients.map(item => {
      return new Promise((resolve) => {
        account.utils.searchItem(item, (productId) => {
          if ( productId instanceof Error ) { return resolve(false); }
          account.utils.addItemToCart(productId, function(result) {
            if ( result instanceof Error ) {
              return resolve(false)
            }
            resolve(true);
          });
        });
      });
    });
    return Promise.all(recept);
  }
}
