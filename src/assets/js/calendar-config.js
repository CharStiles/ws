/* Storage for /calendar; keep this file private-ish (secret URL).
 *
 * SETUP (once, ~5 min) so nothing lives only in someone’s browser:
 *
 * 1. https://console.firebase.google.com → Create project (name it anything)
 * 2. Build → Realtime Database → Create database → start in test mode
 * 3. Rules tab: for this short secret project use:
 *      {
 *        "rules": {
 *          "melanie-calendar": {
 *            ".read": true,
 *            ".write": true
 *          }
 *        }
 *      }
 *    After you print, set ".write": false or delete the database.
 * 4. Data tab → copy the root URL (looks like
 *      https://YOUR-PROJECT-default-rtdb.firebaseio.com)
 *    Paste it as STORE_BASE below (no trailing slash, no .json).
 * 5. Commit this file, deploy, then Download backup often and replace
 *    src/assets/data/melanie-calendar.backup.json so git also has a copy.
 *
 * ADMIN_PIN: export / import / force-release.
 */
window.MEL_CALENDAR = {
  YEAR: 2027,
  DUE: "2026-12-21",
  MESSAGE_LIMIT: 100,
  ADMIN_PIN: "char",
  STORE_BASE: "https://calendar-2f678-default-rtdb.firebaseio.com",
  STORE_PATH: "melanie-calendar",
};
