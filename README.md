# DDD Decor website

Static site (plain HTML, CSS and vanilla JavaScript) hosted on GitHub Pages at ddddecor.com.

## Lead tracking (`js/lead-track.js`)

A small script, loaded on every page, that records which ad click a visitor came from and when they tap a LINE
or phone link. The goal is to match LINE friends, phone enquiries and sales to Google Ads clicks, so offline
conversions can be uploaded to Google Ads. It also supports the investigation of accidental or fake
conversions (see `notes/conversion-timing-plan.md`).

**Current status: opt-in. Only after the visitor accepts the consent banner, data is stored in their browser
and each event is sent to our Cloudflare Worker at `https://t.ddddecor.com/collect` (private repo
`ddddecor-worker`, D1 database, 1-year retention).** Events sent: `ad_landing` (page load with a new Google click
ID), `line_tap`, `phone_tap`, `line_qr_view`.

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
- **Consent banner (opt-in, `REQUIRE_CONSENT = true`):** a bottom bar on mobile and a floating card bottom-left
  on desktop, shown on every page until the visitor chooses. On the first page of a visit it appears after a
  quarter-screen scroll or 5 seconds; on later pages at once. Before a choice, nothing is stored: data lives
  only in page memory and is lost when they leave the page.
  - **ยอมรับ (Accept)** saves what the current page captured (e.g. the gclid of the ad landing page) and turns
    tracking on.
  - **ปฏิเสธ (Reject)** deletes any stored tracking data.
  - The choice itself is kept for 1 year (localStorage and cookie `ddd_lt_consent`).
  - The banner covers our own lead tracking only. GA4 / Google Ads via GTM are not controlled by it.
- Any element with `data-consent-open` reopens the banner (the "ตั้งค่าคุกกี้" button on `privacy-policy.html`).
- The banner pushes `ddd_consent_accept` / `ddd_consent_reject` to the dataLayer, so GA4 shows the accept rate.
- The banner text in `js/lead-track.js` (`BANNER_TEXT_HTML` …) is placeholder copy, to be replaced.

### Developer notes

- Configuration constants (endpoint, retention, limits, session timeout) are at the top of the file.
- Debug: add `?track_debug=1` to any URL to show an overlay and console logs for the rest of the browser
  tab session; `?track_debug=0` turns it off. In DevTools: `window.__leadTrack.getState()`.
  The overlay's "Clear" also resets the consent choice, so the banner shows again.
- Button location comes from the nearest `data-gtm-location` (same as GA4 `click_location`).
- Sending: `ENDPOINT` at the top of `js/lead-track.js`; events go out with `navigator.sendBeacon` and are marked
  `sent`. Unsent ones are retried on the next page load. Events sent in debug mode carry `"debug": true`, so
  test data can be filtered or deleted on the server.
- A desktop LINE QR element can be tracked by adding `data-track="line-qr"` to it.
