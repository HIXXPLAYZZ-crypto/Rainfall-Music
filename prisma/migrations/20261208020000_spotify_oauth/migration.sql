-- CreateTable
CREATE TABLE "SpotifyAccount" (
    "userId" TEXT NOT NULL,
    "encryptedAccess" TEXT NOT NULL,
    "encryptedRefresh" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "scope" TEXT NOT NULL,
    "displayName" TEXT,
    "product" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpotifyAccount_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "SpotifyAccount" ADD CONSTRAINT "SpotifyAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
