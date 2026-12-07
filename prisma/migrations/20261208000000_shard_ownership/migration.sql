CREATE TABLE "Deployment" ("appId" TEXT NOT NULL PRIMARY KEY, "shardCount" INTEGER NOT NULL CHECK ("shardCount">0));
