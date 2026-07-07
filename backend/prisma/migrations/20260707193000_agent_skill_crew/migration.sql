-- Skill packs: the agent "crew" — persona + tool subset + model, org-scoped.
CREATE TABLE "agent_skills" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "persona" TEXT NOT NULL,
    "allowedTools" JSONB,
    "model" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "agent_skills_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "agent_skills_organizationId_slug_key" ON "agent_skills"("organizationId", "slug");
CREATE INDEX "agent_skills_organizationId_idx" ON "agent_skills"("organizationId");
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Task skill routing.
ALTER TABLE "tasks" ADD COLUMN "skillId" TEXT;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "agent_skills"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "tasks_skillId_idx" ON "tasks"("skillId");
