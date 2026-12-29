-- Completes the lean-down refactor (82c9e21), which removed the old product's
-- models from schema.prisma but never wrote the migration to match. The database
-- has carried the pre-lean-down schema ever since, so `prisma migrate dev`
-- generated this DROP set for anyone who added an unrelated field — silently, as
-- a side effect of their own change. That is what this migration defuses.
--
-- SAFE TO RUN AGAIN. This migration was renamed after release, so a database that
-- already has it runs it once more under the new name. Everything is then gone
-- already, and each statement below does nothing.
--
-- FAIL-CLOSED BY DESIGN. Verified empty on the dev database, but this runs via
-- `migrate deploy` in environments nobody here has inspected. Rather than trust
-- that, it refuses to drop a table that holds rows and refuses to drop a column
-- that holds information, aborting the whole transaction with a message naming
-- what stopped it. An environment that still uses these tables gets an error and
-- a human decision, never silent data loss.

DO $$
DECLARE
  t text;
  n bigint;
  blocked text[] := '{}';
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_analysis_results','clock_sessions','cms_blogs','cms_content_projects','cms_media_assets','cms_templates','content_engine_searches','course_documents','course_modules','courses','deployments','device_app_activity','device_enrollment_tokens','device_health_snapshots','device_installed_software','device_missing_patches','device_risk_alerts','devices','document_signatures','employee_productivity_scores','employee_profiles','enrollments','environments','generated_blog_drafts','github_webhook_events','leads','leave_requests','linked_tasks','module_progress','pipeline_runs','pipelines','productivity_events','quiz_attempts','quiz_questions','quizzes','releases','repositories','repository_activities','time_entries','timesheet_weeks','universal_weight_sets'] LOOP
    IF to_regclass(quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
      IF n > 0 THEN blocked := array_append(blocked, format('%s (%s rows)', t, n)); END IF;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'onboardingRequired') THEN
    -- Columns on tables Lumey keeps. onboardingRequired is NOT NULL with a default,
    -- so "non-null" is not evidence of use — more than one distinct value is.
    IF (SELECT count(DISTINCT "onboardingRequired") FROM users) > 1 THEN
      blocked := array_append(blocked, 'users.onboardingRequired (mixed values — onboarding is in use)');
    END IF;
    IF (SELECT count(*) FROM users WHERE "legalName" IS NOT NULL) > 0 THEN
      blocked := array_append(blocked, 'users.legalName (has data)');
    END IF;
    IF (SELECT count(*) FROM users WHERE "onboardingCompletedAt" IS NOT NULL) > 0 THEN
      blocked := array_append(blocked, 'users.onboardingCompletedAt (has data)');
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'daily_updates' AND column_name = 'mood') THEN
    IF (SELECT count(*) FROM daily_updates WHERE mood IS NOT NULL) > 0 THEN
      blocked := array_append(blocked, 'daily_updates.mood (has data)');
    END IF;
  END IF;

  IF array_length(blocked, 1) > 0 THEN
    RAISE EXCEPTION E'Refusing to complete the lean-down: the following still hold data:\n  %\n\nThis environment uses features the Lumey core dropped. Export or migrate that data, then re-run.', array_to_string(blocked, E'\n  ');
  END IF;
END $$;

-- DropForeignKey
ALTER TABLE IF EXISTS "ai_analysis_results" DROP CONSTRAINT IF EXISTS "ai_analysis_results_searchId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "clock_sessions" DROP CONSTRAINT IF EXISTS "clock_sessions_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "cms_blogs" DROP CONSTRAINT IF EXISTS "cms_blogs_authorId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "cms_blogs" DROP CONSTRAINT IF EXISTS "cms_blogs_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "cms_blogs" DROP CONSTRAINT IF EXISTS "cms_blogs_templateId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "cms_media_assets" DROP CONSTRAINT IF EXISTS "cms_media_assets_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "cms_templates" DROP CONSTRAINT IF EXISTS "cms_templates_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "content_engine_searches" DROP CONSTRAINT IF EXISTS "content_engine_searches_createdById_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "content_engine_searches" DROP CONSTRAINT IF EXISTS "content_engine_searches_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "course_documents" DROP CONSTRAINT IF EXISTS "course_documents_courseId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "course_modules" DROP CONSTRAINT IF EXISTS "course_modules_courseId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "deployments" DROP CONSTRAINT IF EXISTS "deployments_deployedBy_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "deployments" DROP CONSTRAINT IF EXISTS "deployments_environmentId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "deployments" DROP CONSTRAINT IF EXISTS "deployments_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "deployments" DROP CONSTRAINT IF EXISTS "deployments_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_app_activity" DROP CONSTRAINT IF EXISTS "device_app_activity_deviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_enrollment_tokens" DROP CONSTRAINT IF EXISTS "device_enrollment_tokens_assignedUserId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_enrollment_tokens" DROP CONSTRAINT IF EXISTS "device_enrollment_tokens_consumedByDeviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_enrollment_tokens" DROP CONSTRAINT IF EXISTS "device_enrollment_tokens_issuedByUserId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_health_snapshots" DROP CONSTRAINT IF EXISTS "device_health_snapshots_deviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_installed_software" DROP CONSTRAINT IF EXISTS "device_installed_software_deviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_missing_patches" DROP CONSTRAINT IF EXISTS "device_missing_patches_deviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_risk_alerts" DROP CONSTRAINT IF EXISTS "device_risk_alerts_deviceId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "device_risk_alerts" DROP CONSTRAINT IF EXISTS "device_risk_alerts_resolvedByUserId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "devices" DROP CONSTRAINT IF EXISTS "devices_ownerUserId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "devices" DROP CONSTRAINT IF EXISTS "devices_revokedByUserId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "document_signatures" DROP CONSTRAINT IF EXISTS "document_signatures_courseDocumentId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "document_signatures" DROP CONSTRAINT IF EXISTS "document_signatures_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "employee_productivity_scores" DROP CONSTRAINT IF EXISTS "employee_productivity_scores_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "employee_profiles" DROP CONSTRAINT IF EXISTS "employee_profiles_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "enrollments" DROP CONSTRAINT IF EXISTS "enrollments_courseId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "enrollments" DROP CONSTRAINT IF EXISTS "enrollments_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "environments" DROP CONSTRAINT IF EXISTS "environments_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "generated_blog_drafts" DROP CONSTRAINT IF EXISTS "generated_blog_drafts_analysisId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "generated_blog_drafts" DROP CONSTRAINT IF EXISTS "generated_blog_drafts_createdById_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "generated_blog_drafts" DROP CONSTRAINT IF EXISTS "generated_blog_drafts_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "leads" DROP CONSTRAINT IF EXISTS "leads_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "leave_requests" DROP CONSTRAINT IF EXISTS "leave_requests_applicantId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "leave_requests" DROP CONSTRAINT IF EXISTS "leave_requests_decidedById_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "linked_tasks" DROP CONSTRAINT IF EXISTS "linked_tasks_repositoryActivityId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "linked_tasks" DROP CONSTRAINT IF EXISTS "linked_tasks_taskId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "module_progress" DROP CONSTRAINT IF EXISTS "module_progress_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "module_progress" DROP CONSTRAINT IF EXISTS "module_progress_moduleId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "pipeline_runs" DROP CONSTRAINT IF EXISTS "pipeline_runs_pipelineId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "pipelines" DROP CONSTRAINT IF EXISTS "pipelines_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "productivity_events" DROP CONSTRAINT IF EXISTS "productivity_events_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "quiz_attempts" DROP CONSTRAINT IF EXISTS "quiz_attempts_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "quiz_attempts" DROP CONSTRAINT IF EXISTS "quiz_attempts_quizId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "quiz_questions" DROP CONSTRAINT IF EXISTS "quiz_questions_quizId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "quizzes" DROP CONSTRAINT IF EXISTS "quizzes_moduleId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "releases" DROP CONSTRAINT IF EXISTS "releases_createdBy_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "releases" DROP CONSTRAINT IF EXISTS "releases_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "repositories" DROP CONSTRAINT IF EXISTS "repositories_createdBy_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "repositories" DROP CONSTRAINT IF EXISTS "repositories_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "repository_activities" DROP CONSTRAINT IF EXISTS "repository_activities_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "repository_activities" DROP CONSTRAINT IF EXISTS "repository_activities_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "time_entries" DROP CONSTRAINT IF EXISTS "time_entries_projectId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "time_entries" DROP CONSTRAINT IF EXISTS "time_entries_taskId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "time_entries" DROP CONSTRAINT IF EXISTS "time_entries_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "timesheet_weeks" DROP CONSTRAINT IF EXISTS "timesheet_weeks_approvedBy_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "timesheet_weeks" DROP CONSTRAINT IF EXISTS "timesheet_weeks_userId_fkey";

-- DropForeignKey
ALTER TABLE IF EXISTS "universal_weight_sets" DROP CONSTRAINT IF EXISTS "universal_weight_sets_updatedBy_fkey";

-- DropIndex
DROP INDEX IF EXISTS "tasks_skillId_idx";

-- AlterTable
ALTER TABLE IF EXISTS "daily_updates" DROP COLUMN IF EXISTS "mood";

-- AlterTable
ALTER TABLE IF EXISTS "users" DROP COLUMN IF EXISTS "legalName",
DROP COLUMN IF EXISTS "onboardingCompletedAt",
DROP COLUMN IF EXISTS "onboardingRequired";

-- DropTable
DROP TABLE IF EXISTS "ai_analysis_results";

-- DropTable
DROP TABLE IF EXISTS "clock_sessions";

-- DropTable
DROP TABLE IF EXISTS "cms_blogs";

-- DropTable
DROP TABLE IF EXISTS "cms_content_projects";

-- DropTable
DROP TABLE IF EXISTS "cms_media_assets";

-- DropTable
DROP TABLE IF EXISTS "cms_templates";

-- DropTable
DROP TABLE IF EXISTS "content_engine_searches";

-- DropTable
DROP TABLE IF EXISTS "course_documents";

-- DropTable
DROP TABLE IF EXISTS "course_modules";

-- DropTable
DROP TABLE IF EXISTS "courses";

-- DropTable
DROP TABLE IF EXISTS "deployments";

-- DropTable
DROP TABLE IF EXISTS "device_app_activity";

-- DropTable
DROP TABLE IF EXISTS "device_enrollment_tokens";

-- DropTable
DROP TABLE IF EXISTS "device_health_snapshots";

-- DropTable
DROP TABLE IF EXISTS "device_installed_software";

-- DropTable
DROP TABLE IF EXISTS "device_missing_patches";

-- DropTable
DROP TABLE IF EXISTS "device_risk_alerts";

-- DropTable
DROP TABLE IF EXISTS "devices";

-- DropTable
DROP TABLE IF EXISTS "document_signatures";

-- DropTable
DROP TABLE IF EXISTS "employee_productivity_scores";

-- DropTable
DROP TABLE IF EXISTS "employee_profiles";

-- DropTable
DROP TABLE IF EXISTS "enrollments";

-- DropTable
DROP TABLE IF EXISTS "environments";

-- DropTable
DROP TABLE IF EXISTS "generated_blog_drafts";

-- DropTable
DROP TABLE IF EXISTS "github_webhook_events";

-- DropTable
DROP TABLE IF EXISTS "leads";

-- DropTable
DROP TABLE IF EXISTS "leave_requests";

-- DropTable
DROP TABLE IF EXISTS "linked_tasks";

-- DropTable
DROP TABLE IF EXISTS "module_progress";

-- DropTable
DROP TABLE IF EXISTS "pipeline_runs";

-- DropTable
DROP TABLE IF EXISTS "pipelines";

-- DropTable
DROP TABLE IF EXISTS "productivity_events";

-- DropTable
DROP TABLE IF EXISTS "quiz_attempts";

-- DropTable
DROP TABLE IF EXISTS "quiz_questions";

-- DropTable
DROP TABLE IF EXISTS "quizzes";

-- DropTable
DROP TABLE IF EXISTS "releases";

-- DropTable
DROP TABLE IF EXISTS "repositories";

-- DropTable
DROP TABLE IF EXISTS "repository_activities";

-- DropTable
DROP TABLE IF EXISTS "time_entries";

-- DropTable
DROP TABLE IF EXISTS "timesheet_weeks";

-- DropTable
DROP TABLE IF EXISTS "universal_weight_sets";

-- DropEnum
DROP TYPE IF EXISTS "AppCategory";

-- DropEnum
DROP TYPE IF EXISTS "CmsBlogStatus";

-- DropEnum
DROP TYPE IF EXISTS "CmsTemplateType";

-- DropEnum
DROP TYPE IF EXISTS "CourseStatus";

-- DropEnum
DROP TYPE IF EXISTS "DeploymentStatus";

-- DropEnum
DROP TYPE IF EXISTS "DeviceAlertSeverity";

-- DropEnum
DROP TYPE IF EXISTS "DeviceAlertType";

-- DropEnum
DROP TYPE IF EXISTS "DeviceEnrollmentStatus";

-- DropEnum
DROP TYPE IF EXISTS "DevicePlatform";

-- DropEnum
DROP TYPE IF EXISTS "DevicePowerState";

-- DropEnum
DROP TYPE IF EXISTS "DeviceRiskLevel";

-- DropEnum
DROP TYPE IF EXISTS "EnvironmentStatus";

-- DropEnum
DROP TYPE IF EXISTS "EnvironmentType";

-- DropEnum
DROP TYPE IF EXISTS "GitProvider";

-- DropEnum
DROP TYPE IF EXISTS "LeadStatus";

-- DropEnum
DROP TYPE IF EXISTS "LeaveStatus";

-- DropEnum
DROP TYPE IF EXISTS "LeaveType";

-- DropEnum
DROP TYPE IF EXISTS "Mood";

-- DropEnum
DROP TYPE IF EXISTS "PipelineStatus";

-- DropEnum
DROP TYPE IF EXISTS "ProductivityCadence";

-- DropEnum
DROP TYPE IF EXISTS "ProductivitySignal";

-- DropEnum
DROP TYPE IF EXISTS "QuestionType";

-- DropEnum
DROP TYPE IF EXISTS "RepositoryActivityType";

-- DropEnum
DROP TYPE IF EXISTS "ScoreBand";

-- DropEnum
DROP TYPE IF EXISTS "SelfRole";

-- DropEnum
DROP TYPE IF EXISTS "TimesheetStatus";

