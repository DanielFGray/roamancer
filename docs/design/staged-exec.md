# Run a command in a staged app

`ops exec <stage> <job> -- <argv>` runs one command once in the image of a staged app's Nomad job, with that job's environment and secrets. It prints the output and exits with the command's exit code.

    ops exec rfchat-staged rfchat-staged -- bin/rfchat rpc 'IO.puts(1)'

Why it exists: the operator's login has no Nomad token, and the allocation runs under rootless Podman on another host. The runner holds the Nomad token, so the run is a job on the runner.

## What the job does

1. Reads the Nomad spec of `<job>`. Fails when Nomad has no such job.
2. Refuses unless the spec's `alchemy.stage` meta equals `<stage>`. The request schema accepts only an app's `<app>-staged` stage, so a live app, a platform stage, or another app's job fails.
3. Clones the `server` task into a Nomad batch job `exec-<runner job id>`: the same image, `Env`, secret templates, Vault role, workload identity and node constraint. The batch job:
   - replaces the image's entrypoint and command with `argv`, which runs without a shell;
   - keeps only the `alchemy.app` and `alchemy.stage` meta, which the workload identity reads. It drops the ownership meta, so no Alchemy resource adopts the job;
   - has no port, no service registration and no restart or reschedule;
   - mounts every host volume read-only.
4. Waits up to five minutes, prints the task's stdout and stderr (up to 1 MiB each), and stops the batch job.
5. Ends with the `Terminated` event's exit code. A task that never ran (a failed image pull or template) ends the job with exit 1, and the Nomad task events print.

The job row in the runner's journal stores `argv`, and the output goes to the job log. Do not pass a secret in `argv`.

## Limits

- The command sees the staged app's secrets and can reach its staged database. The staged copy's data is the staged copy's own, and docs/design/staged-releases.md says what a staged copy can change.
- Only the `server` task is cloned. The `migrate` task shares its image.
- A new job kind: `ops switch <commit>` first, because an older runner refuses the request.

## Not proved

Unit tests prove the request schema, the refusals, the cloned spec and the exit-code path against a fake Nomad. They do not prove that the Podman driver accepts `entrypoint` as a list, or that a Vault-templated task starts as a batch job. Run one `ops exec` against a staged app after the first switch.
