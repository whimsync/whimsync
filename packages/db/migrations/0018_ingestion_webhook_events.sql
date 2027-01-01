-- Queues webhook deliveries for ingestion events in the transaction that
-- changes the ingestion. A trigger, because the API, the worker and the Python
-- extractor all change it. FOR KEY SHARE skips webhooks deleted meanwhile,
-- which would otherwise break the foreign key and with it the change itself.
CREATE FUNCTION "queue_ingestion_webhooks"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  event webhook_event;
  payload jsonb := jsonb_build_object('ingestionId', NEW.id, 'sourceId', NEW.source_id);
BEGIN
  FOR event, payload IN
    SELECT 'ingestion.searchable'::webhook_event, payload
      WHERE NEW.status = 'completed' AND OLD.status <> 'completed'
    UNION ALL
    SELECT 'ingestion.failed', payload || '{"stage": "indexing"}'
      WHERE NEW.status = 'failed' AND OLD.status <> 'failed'
    UNION ALL
    SELECT 'ingestion.memories_ready', payload
      WHERE NEW.dreaming_status = 'completed' AND OLD.dreaming_status <> 'completed'
    UNION ALL
    SELECT 'ingestion.failed', payload || '{"stage": "dreaming"}'
      WHERE NEW.dreaming_status = 'failed' AND OLD.dreaming_status <> 'failed'
  LOOP
    INSERT INTO webhook_deliveries (org_id, workspace_id, webhook_id, type, data)
    SELECT w.org_id, w.workspace_id, w.id, event::text, payload
    FROM webhooks w
    WHERE w.workspace_id = NEW.workspace_id
      AND w.disabled_at IS NULL
      AND event = ANY (w.events)
    FOR KEY SHARE;
  END LOOP;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "ingestion_webhook_events"
AFTER UPDATE OF "status", "dreaming_status" ON "ingestions"
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.dreaming_status IS DISTINCT FROM NEW.dreaming_status)
EXECUTE FUNCTION "queue_ingestion_webhooks"();
