# DDD Decor website

Static site (plain HTML, CSS and vanilla JavaScript) hosted on GitHub Pages at ddddecor.com.

## Lead tracking (`js/lead-track.js`)

A small script, loaded on every page, that records which ad click a visitor came from and when they tap a LINE
or phone link. The goal is to match LINE friends, phone enquiries and sales to Google Ads clicks, so offline
conversions can be uploaded to Google Ads. It also supports the investigation of accidental or fake
conversions (see `notes/conversion-timing-plan.md`).

**Current status: data is stored only in the visitor's own browser. Nothing is sent to any server yet.**

### What is stored

Stored in localStorage key `ddd_lt`, with a compact backup in the first-party cookie `ddd_lt`:

| Data | Example / notes |
| --- | --- |
| `visitor_id` | Random ID created on the first visit |
| `ref_code` | Random short code (e.g. `DDD-7K3Q9M`), reserved for future matching with LINE; not used yet |
| Session | Random session ID, start time, page count; renews after 30 min of inactivity |
| Ad click IDs | `gclid`, `gbraid`, `wbraid`, `gad_source`, `gad_campaignid`, `fbclid`, `msclkid` from the landing URL |
| UTM parameters | `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content` |
| Ad touches | Up to 10 visits that arrived with a Google click ID: IDs, UTMs, landing URL, referrer, time |
| First and last touch | How the visitor first and most recently entered the site (ad, search, referral, direct) |
| Events (max 50) | `line_tap`, `phone_tap`, `line_qr_view`: time, page, button location, seconds since landing |
| Device info (with each event) | Device type, OS, browser, in-app browser (LINE, Facebook, …), screen and window size, language, time zone, user agent |

**Not stored:** names, phone numbers, email addresses, LINE IDs, or anything typed into the site.

**Retention:** ad touches and click IDs older than 90 days are deleted automatically (90 days is the Google
Ads offline conversion window). The cookie expires after 90 days. Safari may delete this data sooner (after
7 days without a visit).

**Why:** to see which Google Ads clicks lead to real enquiries and sales, and to report them to Google Ads
as conversions. This improves ad targeting and avoids paying for clicks that never convert.

### PDPA notes

- The visitor ID, click IDs and user agent are online identifiers. Once they are matched to a LINE account
  or a customer, they are personal data under the Thai PDPA.
- **Before sending is enabled**, update `privacy-policy.html` (in Thai). It currently says no extra trackers
  are used. Describe this data, the purpose, retention, and the Cloudflare Worker that will receive it.
- `REQUIRE_CONSENT` at the top of `js/lead-track.js` (default `false`) switches to consent mode: nothing is
  stored until a consent banner calls `window.__leadTrack.grantConsent()`. `revokeConsent()` deletes all
  stored data.

### Developer notes

- Configuration constants (endpoint, retention, limits, session timeout) are at the top of the file.
- Debug: add `?track_debug=1` to any URL to show an overlay and console logs for the rest of the browser
  tab session; `?track_debug=0` turns it off. In DevTools: `window.__leadTrack.getState()`.
- Button location comes from the nearest `data-gtm-location` (same as GA4 `click_location`).
- To enable sending: set `ENDPOINT` and uncomment the `navigator.sendBeacon` lines in `send()`.
- A desktop LINE QR element can be tracked by adding `data-track="line-qr"` to it.
