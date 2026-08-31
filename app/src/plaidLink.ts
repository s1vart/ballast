import {
  createPlaidLinkSession,
  LinkSuccess,
  LinkExit,
} from 'react-native-plaid-link-sdk';
import { getLinkToken, getUpdateLinkToken, exchangePublicToken } from './api';
import { CLIENT_USER_ID } from './config';

/** Drive a Link session to completion. Resolves on success, rejects with
 *  'cancelled' when the user backs out. */
function openLink(token: string, onSuccess: (s: LinkSuccess) => void, reject: (e: Error) => void) {
  createPlaidLinkSession({
    token,
    onSuccess,
    onExit: (exit: LinkExit) => {
      if (exit.error) {
        reject(new Error(exit.error.displayMessage ?? exit.error.errorMessage ?? 'Link error'));
      } else {
        reject(new Error('cancelled'));
      }
    },
    onEvent: () => {
      // required by the SDK; useful for analytics, not needed here
    },
  })
    .then((session) => session.open())
    .catch(reject);
}

/**
 * Repair an existing connection in place (Plaid "update mode").
 *
 * Deliberately does NOT exchange the public_token: update mode reuses the same
 * item, so there is nothing new to exchange and no token to store. Exchanging it
 * would be what creates a second item — the very thing that renames every
 * account_id/transaction_id and wipes the user's manual categorizations.
 *
 * `accountSelection` reopens the bank's account-picker (fix for NO_ACCOUNTS).
 */
export async function repairBank(itemId: string, accountSelection = false): Promise<void> {
  const token = await getUpdateLinkToken(itemId, accountSelection);
  return new Promise((resolve, reject) => {
    openLink(token, () => resolve(), reject);
  });
}

/**
 * Opens Plaid Link (SDK v13 session API), then exchanges the resulting
 * public_token on the backend.
 *
 * ⚠️ Uses a native module — this will NOT run in Expo Go. You need a
 * development build (see README: `npx expo prebuild` + `npx expo run:android`).
 */
export async function connectBank(): Promise<{ item_id: string; institution: string | null }> {
  const linkToken = await getLinkToken(CLIENT_USER_ID);

  return new Promise((resolve, reject) => {
    openLink(
      linkToken,
      (success: LinkSuccess) => {
        // success.publicToken is short-lived; exchange it server-side immediately.
        exchangePublicToken(success.publicToken).then(resolve).catch(reject);
      },
      reject
    );
  });
}
