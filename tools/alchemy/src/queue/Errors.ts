/**
 * Tagged failures for the queue front end and job units.
 */
import { Schema as S } from "effect";

/** OpenBao token file missing, empty, or rejected by checkToken. */
export class LoginRequired extends S.TaggedError<LoginRequired>()("LoginRequired", {}) {
  override get message() {
    return "run ops login";
  }
}

export class JobNotFound extends S.TaggedError<JobNotFound>()("JobNotFound", {
  id: S.Number,
}) {
  override get message() {
    return `no job ${this.id}`;
  }
}

export class JobNotQueued extends S.TaggedError<JobNotQueued>()("JobNotQueued", {
  id: S.Number,
  state: S.String,
}) {
  override get message() {
    return `job ${this.id} is ${this.state}, expected queued`;
  }
}

export class JobNotStarting extends S.TaggedError<JobNotStarting>()("JobNotStarting", {
  id: S.Number,
  state: S.String,
}) {
  override get message() {
    return `job ${this.id} is ${this.state}, expected starting`;
  }
}

export class JobNotActive extends S.TaggedError<JobNotActive>()("JobNotActive", {
  id: S.Number,
  state: S.String,
}) {
  override get message() {
    return `job ${this.id} is ${this.state}, expected active`;
  }
}

export class CancelRefused extends S.TaggedError<CancelRefused>()("CancelRefused", {
  id: S.Number,
  state: S.String,
}) {
  override get message() {
    return `job ${this.id} is ${this.state}, not cancelable`;
  }
}

/** A stored job names a kind that this runner does not have; an older runner meets a newer row. */
export class UnknownOperation extends S.TaggedError<UnknownOperation>()("UnknownOperation", {
  id: S.Number,
  command: S.String,
}) {
  override get message() {
    return `this runner has no operation ${this.command}; run ops switch`;
  }
}

/** Two branches whose names slug to one stage: the second cannot take the first's stage name. */
export class StageTaken extends S.TaggedError<StageTaken>()("StageTaken", {
  stage: S.String,
  branch: S.String,
  heldBy: S.String,
}) {
  override get message() {
    return `${this.stage} is already the stage of branch ${this.heldBy}; branch ${this.branch} would share its name. Rename one branch, or run \`ops discard ${this.stage}\``;
  }
}

export class UnitsError extends S.TaggedError<UnitsError>()("UnitsError", {
  message: S.String,
}) {}

export class TokenWriteError extends S.TaggedError<TokenWriteError>()("TokenWriteError", {
  message: S.String,
}) {}

/** Deploy refused: the named plan job is missing, wrong, or no longer the newest finish. */
export class PlanStale extends S.TaggedError<PlanStale>()("PlanStale", {
  planJobId: S.Number,
  reason: S.String,
}) {
  override get message() {
    return `the plan in job ${this.planJobId} is stale (${this.reason}): run the plan again`;
  }
}

/**
 * The queue database holds a migration this runner does not know: newer runner code wrote it,
 * and `ops switch --rollback` went back past that code. The older code may misread its rows.
 */
export class NewerDatabase extends S.TaggedError<NewerDatabase>()("NewerDatabase", {
  version: S.Number,
  known: S.Number,
}) {
  override get message() {
    return `the queue database is at migration ${this.version}, newer than this runner's ${this.known}; switch to newer runner code`;
  }
}
