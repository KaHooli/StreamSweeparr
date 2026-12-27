-- Guard rails for unattended sweeps, and saying what they did.
--
-- `sweepChangeLimit` holds a LIVE sweep that would change more than expected,
-- and `streamingGraceDays` waits out a short licensing gap before acting on it.
-- Both default to 0 (off): they alter what a sweep does, and an upgrade must not
-- stop somebody's working schedule. `RunLog.held` records a sweep the limit
-- stopped.
--
-- `runLogRetentionDays` does default to on. Nothing ever deleted a run, each can
-- carry a 2000-line log, and only the most recent ones are reachable from the
-- UI — which are kept however old they are.
--
-- `availabilityKey` fixes cached answers outliving a change of streaming
-- services: they were matched against the old selection and kept for the whole
-- cache window. It is left null on existing rows, meaning "trust until it
-- expires", so upgrading does not spend a library's worth of provider credits.
ALTER TABLE "Settings" ADD COLUMN "sweepChangeLimit" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Settings" ADD COLUMN "streamingGraceDays" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Settings" ADD COLUMN "runLogRetentionDays" INTEGER NOT NULL DEFAULT 90;
ALTER TABLE "Settings" ADD COLUMN "notifyKind" TEXT NOT NULL DEFAULT 'discord';
ALTER TABLE "Settings" ADD COLUMN "notifyUrl" TEXT;
ALTER TABLE "Settings" ADD COLUMN "notifyOnFailure" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "notifyOnDelete" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "RunLog" ADD COLUMN "reclaimedBytes" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "RunLog" ADD COLUMN "held" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "MediaItem" ADD COLUMN "sizeOnDisk" DOUBLE PRECISION;
ALTER TABLE "MediaItem" ADD COLUMN "availabilityKey" TEXT;
ALTER TABLE "MediaItem" ADD COLUMN "lastAnswer" BOOLEAN;
ALTER TABLE "MediaItem" ADD COLUMN "answerChangedAt" TIMESTAMP(3);
ALTER TABLE "Episode" ADD COLUMN "lastAnswer" BOOLEAN;
ALTER TABLE "Episode" ADD COLUMN "answerChangedAt" TIMESTAMP(3);

-- Seed the last answer from what is stored, so the first change after upgrading
-- is recognised as a change. Unknown and assumed rows hold no answer to seed.
UPDATE "MediaItem" SET "lastAnswer" = "onStreaming"
  WHERE "type" = 'MOVIE' AND NOT "streamingUnknown" AND NOT "skipped";
UPDATE "Episode" SET "lastAnswer" = "onStreaming"
  WHERE NOT "streamingUnknown" AND NOT "streamingInferred";
