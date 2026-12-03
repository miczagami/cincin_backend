/**
 * The unsubscribe link in notification emails (#41), for a player who isn't signed in:
 *   GET  /api/unsubscribe?token=…  — the link in the email's footer: unsubscribes, and says so
 *   POST /api/unsubscribe?token=…  — a mail client's one-click unsubscribe (RFC 8058, from the
 *                                    email's List-Unsubscribe header): the same, answered 200
 * A token that was tampered with or has expired changes nothing, and the page sends the player to
 * Settings instead. Limited per IP like any other request without a sign-in (src/app.js).
 */
const express = require("express");
const router = express.Router();
const { unsubscribe } = require("../services/emailUnsubscribe");
const { requestContext } = require("../services/consentService");
const { appLink } = require("../services/appLinks");

// What the player is told they won't get any more, per email list
const UNSUBSCRIBED = {
  service: "You won't get CinCin notification emails any more. Emails about your account and billing still arrive.",
  marketing: "You won't get offers and news from CinCin by email any more.",
};

/** A plain page: the heading and one paragraph, then a link to the app's Settings. */
function page(heading, text) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CinCin</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:48px auto;padding:0 16px;line-height:1.5;">
  <h1 style="font-size:22px;">${heading}</h1>
  <p>${text}</p>
  <p><a href="${appLink("settings")}">Open Settings in CinCin</a></p>
</body>
</html>`;
}

async function handle(req, res, next) {
  try {
    const list = await unsubscribe(req.query.token, requestContext(req));
    if (!list) {
      return res.status(400).type("html").send(page(
        "This link has expired",
        "Nothing was changed. You can manage which emails you get in the app's Settings."
      ));
    }
    res.type("html").send(page(
      "You're unsubscribed",
      `${UNSUBSCRIBED[list]} You can turn emails back on in the app's Settings.`
    ));
  } catch (err) { next(err); }
}

router.get("/", handle);
router.post("/", handle);

module.exports = router;
