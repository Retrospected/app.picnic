import type { PicnicHomey } from '../../lib/baseclass';

// What Homey hands a widget's API handler: the Homey the app runs in, and the
// account the widget was set up for, which it names in the query.
interface WidgetRequest {
  homey: PicnicHomey;
  query?: Record<string, string>;
}

// The account the widget is about. One nobody picked an account for, or one
// whose account has since been removed, is about the main account: the
// answer says which, so the widget knows whose news to take.
function accountOf({ homey, query }: WidgetRequest) {
  const id = query && typeof query.account === 'string' ? query.account : null;
  const account = homey.app.widgetAccount(id);
  if (!account) throw new Error(homey.__('errors.account-gone'));
  return account;
}

// Everything the widget draws, in one call. It asks again every half minute
// and is told about a change as it happens, so this is asked often enough
// that it may not go to Picnic: it reads what the poll last wrote down.
export async function getState(request: WidgetRequest) {
  return await accountOf(request).getDeliveryWidgetState();
}

// The same, as fresh as Picnic can make it: for a widget that just came
// into view. The app decides how often that reaches Picnic.
export async function refresh(request: WidgetRequest) {
  return await accountOf(request).refreshDeliveryWidgetState();
}
