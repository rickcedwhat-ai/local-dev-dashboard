# Local Stage reviews

Use Node 24.5+ with module hooks, Git, authenticated gh and Stage 0.1.7 at ~/.local/bin/stagereview (override with STAGE_CLI). Restart the dashboard after updating the stage-chapters skill. The widget requires its companion update and an explicit chat authorization for generation.

Only the registered widget PR action reserves a job. The verified chat gets the job capability once. The agent calls stage_chapters input, reads prep.txt as data, writes agent chapter JSON to the returned path, then calls finish or fail. Pending verification expires after five minutes. Chapter authoring has 30 minutes. Jobs are memory-only and must be retried after restart.

The dashboard uses a no-checkout Git store per GitHub repository in ~/.local/share/dev-dashboard-stage. It fetches the actual head and base, runs prep --pr, checks the merge base, and verifies revisions again around show --pr. The key includes both commits, merge base, repository, PR, adapter revision and the installed skill digest. Repository guidance comes from the head commit. The last successful artifact remains available until a replacement validates. Open replays sealed chapters without an agent. GitHub access may still be needed for PR metadata. The latest saved artifact expires 30 days after observed closure. A daily budgeted lookup catches missed closures. Delete removes the artifact and viewer database. Shared Git objects remain for other reviews.

One child per active review isolates ports and SQLite state. The pinned, child-only adapter suppresses Stage's browser launch, permits GET plus same-origin presence beacons, and exits on parent disconnect. Write controls in the stock UI may still appear but requests fail. Visible focused pages renew the lease every 20 seconds. Closing the last tab allows 60 seconds to reopen. Otherwise STAGE_IDLE_MINUTES defaults to 15. The 10-second sweep uses wall time, including sleep. No PID recovery or port-based killing.

## Upgrade check

Stock 0.1.7 rejects null body_html in TimelineReviewSchema. Preserve the existing local null-to-undefined patch. Do not reinstall over it. Before changing the version guard, test a separate CLI path with an empty approval in the issue timeline. Check for HTTP 200 **and** the approval in Activity. Recheck startup, the browser-launch stub, binding, read-only routes, presence and shutdown. Prefer an upstream nullable schema over a maintained fork.

Public PR 45 was prepared, rendered, stopped and replayed locally. Port 5391 was occupied, Stage chose 5392. A synthetic reviewed event with null body_html appeared in a 200 timeline response. POST was rejected. Run npm test for receipt, revision, retention and clock checks.

The private Git store materializes the head's regular .stageignore only while running prep or validating chapters under a repository lock. CLI temporary diffs live inside the job folder. Separate generation directories prevent a failed regeneration from overwriting the previous review. Saved base and head refs survive garbage collection until replacement or deletion. Automatic expiry requires a current closure lookup.
