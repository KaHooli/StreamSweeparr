-- A cap on how many indexer searches one sweep ends with.
--
-- The end-of-run search asks for everything monitored that has no file. With a
-- large backlog that is over a thousand indexer queries, on every sweep. A cap
-- only helps if successive sweeps reach different titles, so each row records
-- when it was last searched for and the longest-waiting go first.
--
-- `searchLimit` defaults to 0 (no limit), which is how it has always behaved.
-- `lastSearchedAt` starts NULL, "never searched": earlier searches were not
-- recorded, and guessing would only push titles to the back of the queue.
-- `searchFirst` marks a title a sweep has re-monitored and not yet searched for.
ALTER TABLE "Settings" ADD COLUMN "searchLimit" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "MediaItem" ADD COLUMN "lastSearchedAt" TIMESTAMP(3);
ALTER TABLE "MediaItem" ADD COLUMN "searchFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Episode" ADD COLUMN "lastSearchedAt" TIMESTAMP(3);
ALTER TABLE "Episode" ADD COLUMN "searchFirst" BOOLEAN NOT NULL DEFAULT false;
