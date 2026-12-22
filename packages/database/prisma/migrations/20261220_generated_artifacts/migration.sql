CREATE TYPE "GeneratedArtifactKind" AS ENUM ('image', 'markdown');
CREATE TYPE "GeneratedArtifactStatus" AS ENUM ('pending', 'ready', 'deleting');

-- 删除会话后，已发布的资料仍保留至原到期时间。
CREATE TABLE "generated_artifacts" (
    "id" UUID NOT NULL,
    "owner_session_hash" VARCHAR(64) NOT NULL,
    "source_run_id" UUID NOT NULL,
    "kind" "GeneratedArtifactKind" NOT NULL,
    "file_name" VARCHAR(150) NOT NULL,
    "mime_type" VARCHAR(32) NOT NULL,
    "byte_length" INTEGER NOT NULL,
    "object_key" TEXT NOT NULL,
    "status" "GeneratedArtifactStatus" NOT NULL DEFAULT 'pending',
    "reserved_until" TIMESTAMPTZ(6) NOT NULL,
    "archived_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "generated_artifacts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "generated_artifacts_size_check" CHECK ("byte_length" > 0),
    CONSTRAINT "generated_artifacts_archive_check" CHECK (
        ("status" <> 'ready' AND "archived_at" IS NULL AND "expires_at" IS NULL)
        OR ("archived_at" IS NOT NULL AND "expires_at" IS NOT NULL AND "expires_at" = "archived_at" + INTERVAL '168 hours')
    )
);

CREATE UNIQUE INDEX "generated_artifacts_source_run_id_kind_key" ON "generated_artifacts"("source_run_id", "kind");
CREATE UNIQUE INDEX "generated_artifacts_object_key_key" ON "generated_artifacts"("object_key");
CREATE INDEX "generated_artifacts_owner_session_hash_status_expires_at_idx" ON "generated_artifacts"("owner_session_hash", "status", "expires_at");
CREATE INDEX "generated_artifacts_status_reserved_until_idx" ON "generated_artifacts"("status", "reserved_until");
CREATE INDEX "generated_artifacts_status_expires_at_idx" ON "generated_artifacts"("status", "expires_at");
CREATE INDEX "generated_artifacts_status_updated_at_idx" ON "generated_artifacts"("status", "updated_at");
