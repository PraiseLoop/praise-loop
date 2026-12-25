# Meta App Review: Facebook-only submission draft (#263)

Drafted 2026-12-25 for the owner to submit. **Not submitted, and not ready to submit**: see the
blockers first. It covers Facebook Pages only. Instagram needs its own live test, two more
permissions and its own recordings. Requirements were read from Meta's pages on 2026-12-25 (sources
at the end); check them again before submitting.

## Blockers

| Blocker | Why it matters | Who |
| --- | --- | --- |
| No address reviewers can reach | Meta rejects the whole submission if it cannot test the app. `dev.praiseloop.ca` is blocked outside the owner's home. Needs production hosting (#90) or a review environment, with its own redirect address and a review login | Owner and code |
| Business Verification | Meta says the business must be registered with local authorities, and Advanced Access needs a verified business. The help pages do not mention sole proprietors. Check Security Center for "Start verification" or "Ineligible" | Owner |
| Privacy policy does not mention Meta | The published policy still describes Buffer and says nothing about Facebook data, Page tokens or posting to a Page | Website repo |
| `pages_read_engagement` recording | Meta expects the app to show content read from a Page post. PraiseLoop reads Page details but never shows a post back | Code (below) |
| `pages_manage_posts` recording | Meta expects creating, editing **and** deleting a post. PraiseLoop only creates | Code (below) |

### Product gap for the recordings

The permissions page has no exception for an app that only publishes. The smallest change that would
match its recording steps: after publishing, show the live Facebook post (text, picture and link) on
its card, and let the owner edit its caption or delete it from there. `getPostStatus` in
`lib/integrations/metaPublishing.ts` already reads a post's link but nothing calls it. Submitting
without this is possible but risks rejection. This is not built and needs its own issue.

## Permissions to request

Only these three. Do not request the `instagram_*` permissions in this submission, and remove
`business_management` if the dashboard allows it: Meta added it, PraiseLoop does not use it, and
unneeded permissions are a common reason for rejection. The connect dialog currently asks for the
Instagram permissions too, so a Facebook-only release also needs the requested scopes to be reduced
(`META_SCOPES`, or a `META_CONFIG_ID` configuration).

The texts below describe the app **as it works today**. Update them if the product gap is closed.

### `pages_show_list`

> PraiseLoop helps local businesses turn their customer reviews into posts. After a business owner
> connects Facebook, we use pages_show_list to list the Pages they manage, so they can choose which
> Page each of their businesses in PraiseLoop posts to. Without it the owner could not pick a Page,
> and we could not confirm that they manage it. We show the list only to that owner, on the
> Connections screen.

### `pages_read_engagement`

> We use pages_read_engagement to read details of the Pages the owner chose to share: the Page's
> name and ID, and which tasks the owner may perform on it. We show the Page name so the owner can
> recognise the right Page, and we use the tasks to disable a Page where the owner is not allowed to
> create content, with the reason, instead of letting a scheduled post fail later. It is also a
> required dependency of pages_manage_posts. We do not read follower names, profile pictures or
> messages.

### `pages_manage_posts`

> We use pages_manage_posts to publish a photo post to the Page the owner chose. PraiseLoop prepares
> an image and caption from one of the business's own customer reviews. The owner reads it, can edit
> the caption, approves it, and confirms a time. At that time we publish that one approved image and
> caption to their Page. Nothing is published without the owner's approval, and a scheduled post can
> be cancelled before it is sent.

## Recording plan

One continuous recording can serve all three permissions; attach it to each. Record at 1080p or
better with the browser window no wider than 1440, in English, no sound, a large cursor, mostly
mouse. Add captions where a button is not obvious. Use the synthetic demo business, and keep email,
notifications and other tabs out of the frame.

1. Sign in to PraiseLoop and open **Connections**. It shows nothing connected. *Caption: "The owner
   has not connected Facebook yet."*
2. Click **Connect** and show the whole Facebook dialog, including choosing the Page and every
   permission being granted. If you have connected before, remove PraiseLoop under Facebook's
   Business Integrations first, or the dialog is shortened.
3. Back on Connections, open the posting target list and choose the Page. *Caption:
   "pages_show_list: the owner's Pages. pages_read_engagement: Page name and whether they may post."*
4. Open **This week**, show the image and caption, edit the caption, and approve the post.
5. Open **Schedule**, set a time a few minutes ahead, select the post and confirm. Cut the wait.
   *Caption: "pages_manage_posts: publishes the approved post at the chosen time."*
6. Show the post marked as posted in PraiseLoop, then open the Page on Facebook and show it live.
7. If the product gap is closed: show the post's content in PraiseLoop, edit it, delete it, and show
   each change on the Page.
8. Click **Disconnect** to show how the owner withdraws access.

## Notes for the reviewer (draft)

> PraiseLoop is a web app at [REVIEW ADDRESS]. Sign in with the review account provided in this
> form; it has a demo business with approved sample posts. Open Connections and choose "Connect
> Instagram or Facebook" to log in with your own Facebook test account and select a Page. Choose
> that Page as the posting target. Then open Schedule, set a time a few minutes ahead, select a
> sample post and confirm. It appears on your Page within about a minute of that time. All reviews
> in the demo business are made-up sample data.

Give the review account's password only in Meta's form. Never put it here, and never give Meta a
personal Facebook login; reviewers use their own test accounts. Posting must be switched on in the
review environment, and the review account needs a plan that includes automatic posting.

## App settings to complete

- [ ] App icon, 1024×1024, with no Meta logos
- [ ] Privacy policy URL, after the policy covers Facebook
- [ ] User data deletion: the pages read do not mention this field, so check the dashboard.
      PraiseLoop has account deletion and an in-app **Disconnect** that removes stored Page tokens
- [ ] Category and a contact email that is read
- [ ] App purpose: **Clients**, because other businesses will use it
- [ ] Redirect address for the environment being reviewed
- [ ] At least one successful API call per permission in the 30 days before submitting. The live
      post on 2026-12-24 may cover this until 2027-01-23; check that the dashboard shows it

## Data handling questions (owner answers)

These are legal statements, so the owner must answer them. Meta asks for:

1. Every processor or service provider that can access data received from Meta, its category, and
   the countries where it processes that data. Review the hosting, tunnel and backup providers.
2. The legal entity responsible for the data, and its country.
3. Whether personal data was given to public authorities for national security requests in the past
   12 months.
4. Which policies exist for such requests: legality review, challenging them, minimising data,
   documenting them, or none.

## Order of work

1. Check whether Business Verification is available for this business.
2. Decide on the product gap, and build it if yes.
3. Set up the reviewable environment and update the privacy policy.
4. Reduce the requested permissions to the three above and repeat the live test there.
5. Record, complete the app settings, submit. Meta says to expect a decision within a week. Keep the
   app in Development mode until approval.

## Sources

Read 2026-12-25:

- [Submission guide](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide)
- [App Review](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review)
- [Permissions reference](https://developers.facebook.com/docs/permissions)
- [Data handling questions](https://developers.facebook.com/docs/development/release/data-handling-questions/questions-preview)
- [About business verification](https://www.facebook.com/business/help/1095661473946872)
- [Accepted verification documents](https://www.facebook.com/business/help/159334372093366): incorporation
  papers, business registration or licence, a government-issued business tax document (not
  self-filed), or a business bank statement; a utility bill proves only address and phone
