-- CreateIndex
CREATE INDEX "audit_event_subjectType_subjectId_seq_idx" ON "audit_event"("subjectType", "subjectId", "seq");
