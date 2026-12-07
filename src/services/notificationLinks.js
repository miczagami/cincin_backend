/**
 * Where a notification takes the player: the app path its push and email link to, which its
 * in-app copy stores (data.appPath) for the app's notification list to open. One mapping, so
 * all three open the same screen.
 */
const { appPaths } = require("./appLinks");

/** The app path a notification opens (`data` carries its type and the IDs its screen needs). */
function notificationAppPath(data) {
  if (!data) return appPaths.home();

  switch (data.type) {
    case "game_invite":
    case "club_game_open": // a game opened for the player's club: its join screen, with its code
      return appPaths.gameJoin(data);
    case "club_game_submitted": // the admin approves or rejects it on the club screen
    case "club_game_approved":
    case "club_game_rejected":
    case "club_member_joined":
    case "club_handed_to_you": // the club the player now runs
    case "club_approval":
    case "weekly_standings":
    case "season_ending": // the club screen shows the season that is ending, and its standings
      return appPaths.club(data);
    case "season_ended":
      return appPaths.seasonResults(data);
    case "palate_updated":
      return appPaths.palateProfile();
    case "monthly_palate_wrapped":
      return appPaths.palateWrapped();
    case "payment_failed":
      return appPaths.subscription();
    default:
      return appPaths.notifications();
  }
}

/**
 * A notification's data with the app path its push and email open (`appPath`), which the
 * app's notification list opens when it is tapped.
 */
function withAppPath(type, data) {
  return { ...(data || {}), appPath: notificationAppPath({ ...(data || {}), type }) };
}

module.exports = { notificationAppPath, withAppPath };
