-- AlterTable
ALTER TABLE "game_players" ADD COLUMN     "instanceId" TEXT;

-- CreateTable
CREATE TABLE "api_instances" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "beatAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_instances_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "game_players" ADD CONSTRAINT "game_players_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "api_instances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
