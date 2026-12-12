-- Existing runs and every special stream keep their PostgreSQL event history.
CREATE TYPE "StreamEventBackend" AS ENUM ('postgres', 'redis');
CREATE TYPE "StreamReplayState" AS ENUM ('available', 'degraded');

ALTER TABLE "stream_runs"
    ADD COLUMN "event_backend" "StreamEventBackend" NOT NULL DEFAULT 'postgres',
    ADD COLUMN "replay_state" "StreamReplayState" NOT NULL DEFAULT 'available',
    ADD CONSTRAINT "stream_runs_event_backend_kind_check"
        CHECK ("event_backend" = 'postgres' OR "kind" = 'chat'),
    ADD CONSTRAINT "stream_runs_postgres_replay_state_check"
        CHECK ("event_backend" = 'redis' OR "replay_state" = 'available');

CREATE FUNCTION "enforce_stream_run_replay_contract"() RETURNS TRIGGER AS $$
BEGIN
    IF NEW."event_backend" IS DISTINCT FROM OLD."event_backend" THEN
        RAISE EXCEPTION 'StreamRun event backend is immutable';
    END IF;
    IF OLD."replay_state" = 'degraded' AND NEW."replay_state" <> 'degraded' THEN
        RAISE EXCEPTION 'StreamRun replay state cannot recover';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "stream_runs_replay_contract_trigger"
    BEFORE UPDATE ON "stream_runs"
    FOR EACH ROW EXECUTE FUNCTION "enforce_stream_run_replay_contract"();

CREATE TABLE "completed_assistant_messages" (
    "id" TEXT NOT NULL,
    "stream_run_id" UUID NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "owner_session_hash" VARCHAR(64) NOT NULL,
    "role" VARCHAR(9) NOT NULL DEFAULT 'assistant',
    "parts" JSONB NOT NULL,
    "payload_byte_length" INTEGER NOT NULL,
    "payload_sha256" VARCHAR(64) NOT NULL,
    "source_run_kind" "StreamRunKind" NOT NULL DEFAULT 'chat',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "completed_assistant_messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "completed_assistant_messages_role_check" CHECK ("role" = 'assistant'),
    CONSTRAINT "completed_assistant_messages_source_run_kind_check" CHECK ("source_run_kind" = 'chat'),
    CONSTRAINT "completed_assistant_messages_payload_byte_length_check" CHECK ("payload_byte_length" >= 0),
    CONSTRAINT "completed_assistant_messages_payload_sha256_check" CHECK ("payload_sha256" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "completed_assistant_messages_stream_run_id_key"
    ON "completed_assistant_messages"("stream_run_id");
CREATE INDEX "completed_assistant_messages_owner_session_hash_conversatio_idx"
    ON "completed_assistant_messages"("owner_session_hash", "conversation_id");

ALTER TABLE "completed_assistant_messages"
    ADD CONSTRAINT "completed_assistant_messages_stream_run_id_fkey"
    FOREIGN KEY ("stream_run_id") REFERENCES "stream_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "enforce_completed_assistant_message_immutability"() RETURNS TRIGGER AS $$
BEGIN
    IF (NEW."id", NEW."stream_run_id", NEW."conversation_id", NEW."owner_session_hash",
        NEW."role", NEW."parts", NEW."payload_byte_length", NEW."payload_sha256", NEW."source_run_kind")
        IS DISTINCT FROM
        (OLD."id", OLD."stream_run_id", OLD."conversation_id", OLD."owner_session_hash",
        OLD."role", OLD."parts", OLD."payload_byte_length", OLD."payload_sha256", OLD."source_run_kind") THEN
        RAISE EXCEPTION 'Completed assistant message is immutable';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "completed_assistant_messages_immutability_trigger"
    BEFORE UPDATE ON "completed_assistant_messages"
    FOR EACH ROW EXECUTE FUNCTION "enforce_completed_assistant_message_immutability"();
