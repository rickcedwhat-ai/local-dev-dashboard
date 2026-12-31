# Local Stage reviews

Use Node 24.5+ with module hooks, Git, authenticated gh and Stage 0.1.7 at ~/.local/bin/stagereview (override with STAGE_CLI). Restart the dashboard after updating the stage-chapters skill. The widget requires its companion update and an explicit chat authorization for generation.

Only the registered widget PR action reserves a job. The verified chat gets the job capability once. The agent calls stage_chapters input, reads prep.txt as data, writes agent chapter JSON to the returned path, then calls finish or fail. Pending verification expires after five minutes. Chapter authoring has 30 minutes. Jobs are memory-only and must be retried after restart.

The dashboard uses a no-checkout Git store per GitHub repository in ~/.local/share/dev-dashboard-stage. It fetches the actual head and base, runs prep --pr, checks the merge base, and verifies revisions again around show --pr. The key includes both commits, merge base, repository, PR, adapter revision and the installed skill digest. Repository guidance comes from the head commit. The last successful artifact remains available until a replacement validates. Open replays sealed chapters without an agent. GitHub access may still be needed for PR metadata. The latest saved artifact expires 30 days after observed closure. A daily budgeted lookup catches missed closures. Delete removes the artifact and viewer database. Shared Git objects remain for other reviews.

One child per active review isolates ports and SQLite state. The pinned, child-only adapter suppresses Stage's browser launch, permits GET plus same-origin presence beacons, and exits on parent disconnect. Write controls in the stock UI may still appear but requests fail. Visible focused pages renew the lease every 20 seconds. Closing the last tab allows 60 seconds to reopen. Otherwise STAGE_IDLE_MINUTES defaults to 15. The 10-second sweep uses wall time, including sleep. No PID recovery or port-based killing.

## Upgrade check

Stock 0.1.7 rejects null body_html in TimelineReviewSchema. Preserve the existing local null-to-undefined patch. Do not reinstall over it. Before changing the version guard, test a separate CLI path with an empty approval in the issue timeline. Check for HTTP 200 **and** the approval in Activity. Recheck startup, the browser-launch stub, binding, read-only routes, presence and shutdown. Prefer an upstream nullable schema over a maintained fork.

Public PR 45 was prepared, rendered, stopped and replayed locally. Port 5391 was occupied, Stage chose 5392. A synthetic reviewed event with null body_html appeared in a 200 timeline response. POST was rejected. Run npm test for receipt, revision, retention and clock checks.

## Optional Fallow evidence

On macOS set STAGE_FALLOW_BIN to an absolute trusted native Fallow 4.2.0 binary, default ~/.local/bin/fallow. No package installation. The initial allowlist recognizes the exact three root scripts and devDependency pin used in Smart Vision #355. Scripts are matched as data only. New versions or command variants need fixture validation before enabling them.

After receipt verification, fetch the exact commits into a disposable Git repo with hooks and global config disabled. Use direct audit, brief and decisions arguments under sandbox-exec with a clean environment, no network and writes confined to scratch. The default-deny profile is macOS-specific and can break after OS changes. Missing isolation, unsupported tools, timeout or malformed reports leave a standard review. An unavailable audit is never a pass.

The prep includes limited examples, separate introduced, worsened and inherited counts, and review questions. Check reports.json beside review.json for the complete deterministic evidence. Findings are leads, not confirmed defects. Peer manifests can be missing without installation.

Verified against Smart Vision #355 at c3d0795 with base b4dbba5. Fallow returned one inherited unused dev dependency warning for @tanstack/intent and the new dependency question for Fallow. The gate passed. Both the two-chapter standard review and this three-chapter review including excluded files reopened in parallel. Local Chromium rendered both. Simulated 16-minute idle expiry released both ports.
The private Git store materializes the head's regular .stageignore only while running prep or validating chapters under a repository lock. CLI temporary diffs live inside the job folder. Separate generation directories prevent a failed regeneration from overwriting the previous review. Saved base and head refs survive garbage collection until replacement or deletion. Automatic expiry requires a current closure lookup.
