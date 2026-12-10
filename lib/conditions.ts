import type Homey from 'homey';
import BaseClass, { type PicnicHomey } from './baseclass';
import type Account from './account';

export default class Conditions extends BaseClass {

  private _groceriesOrderedCondition?: Homey.FlowCard;
  private _accountGroceriesOrderedCondition?: Homey.FlowCard;

  constructor({homey}: { homey: PicnicHomey }) {
    super();
    this.homey = homey;
  }

  async onInit() {
    this.homey.app.debug("INIT Conditions")

    const ordered = (account: Account | null) => {
      const order_status = account ? account.settings.get("order_status") : null;
      if (order_status == "groceries_ordered" || order_status == "delivery_announced"){
        return true;
      } else {
        return false;
      }
    };

    // as it always was, about the account that was there before there could be more
    this._groceriesOrderedCondition = this.homey.flow
    .getConditionCard('groceries_ordered')
    .registerRunListener(async () => ordered(this.homey.app.account()));

    // and the one that asks which account
    this._accountGroceriesOrderedCondition = this.homey.flow
    .getConditionCard('account_groceries_ordered')
    .registerRunListener(async (args) => ordered(this.homey.app.accountFor(args["account"])))
    .registerArgumentAutocompleteListener('account', query => this.homey.app.accountChoices(query, false));
  }
}
