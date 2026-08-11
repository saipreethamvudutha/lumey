-- Completes the lean-down refactor (82c9e21), which removed the Exargen-specific
-- models from schema.prisma but never wrote the migration to match. The database
-- has carried the pre-lean-down schema ever since, so `prisma migrate dev`
-- generated this DROP set for anyone who added an unrelated field — silently, as
-- a side effect of their own change. That is what this migration defuses.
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
  IF (SELECT count(*) FROM daily_updates WHERE mood IS NOT NULL) > 0 THEN
    blocked := array_append(blocked, 'daily_updates.mood (has data)');
  END IF;

  IF array_length(blocked, 1) > 0 THEN
    RAISE EXCEPTION E'Refusing to complete the lean-down: the following still hold data:\n  %\n\nThis environment uses features the Lumey core dropped. Export or migrate that data, then re-run.', array_to_string(blocked, E'\n  ');
  END IF;
END $$;

-- DropForeignKey
ALTER TABLE "ai_analysis_results" DROP CONSTRAINT "ai_analysis_results_searchId_fkey";

-- DropForeignKey
ALTER TABLE "clock_sessions" DROP CONSTRAINT "clock_sessions_userId_fkey";

-- DropForeignKey
ALTER TABLE "cms_blogs" DROP CONSTRAINT "cms_blogs_authorId_fkey";

-- DropForeignKey
ALTER TABLE "cms_blogs" DROP CONSTRAINT "cms_blogs_projectId_fkey";

-- DropForeignKey
ALTER TABLE "cms_blogs" DROP CONSTRAINT "cms_blogs_templateId_fkey";

-- DropForeignKey
ALTER TABLE "cms_media_assets" DROP CONSTRAINT "cms_media_assets_projectId_fkey";

-- DropForeignKey
ALTER TABLE "cms_templates" DROP CONSTRAINT "cms_templates_projectId_fkey";

-- DropForeignKey
ALTER TABLE "content_engine_searches" DROP CONSTRAINT "content_engine_searches_createdById_fkey";

-- DropForeignKey
ALTER TABLE "content_engine_searches" DROP CONSTRAINT "content_engine_searches_projectId_fkey";

-- DropForeignKey
ALTER TABLE "course_documents" DROP CONSTRAINT "course_documents_courseId_fkey";

-- DropForeignKey
ALTER TABLE "course_modules" DROP CONSTRAINT "course_modules_courseId_fkey";

-- DropForeignKey
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_deployedBy_fkey";

-- DropForeignKey
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_environmentId_fkey";

-- DropForeignKey
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_projectId_fkey";

-- DropForeignKey
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE "device_app_activity" DROP CONSTRAINT "device_app_activity_deviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_enrollment_tokens" DROP CONSTRAINT "device_enrollment_tokens_assignedUserId_fkey";

-- DropForeignKey
ALTER TABLE "device_enrollment_tokens" DROP CONSTRAINT "device_enrollment_tokens_consumedByDeviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_enrollment_tokens" DROP CONSTRAINT "device_enrollment_tokens_issuedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "device_health_snapshots" DROP CONSTRAINT "device_health_snapshots_deviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_installed_software" DROP CONSTRAINT "device_installed_software_deviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_missing_patches" DROP CONSTRAINT "device_missing_patches_deviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_risk_alerts" DROP CONSTRAINT "device_risk_alerts_deviceId_fkey";

-- DropForeignKey
ALTER TABLE "device_risk_alerts" DROP CONSTRAINT "device_risk_alerts_resolvedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "devices" DROP CONSTRAINT "devices_ownerUserId_fkey";

-- DropForeignKey
ALTER TABLE "devices" DROP CONSTRAINT "devices_revokedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "document_signatures" DROP CONSTRAINT "document_signatures_courseDocumentId_fkey";

-- DropForeignKey
ALTER TABLE "document_signatures" DROP CONSTRAINT "document_signatures_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE "employee_productivity_scores" DROP CONSTRAINT "employee_productivity_scores_userId_fkey";

-- DropForeignKey
ALTER TABLE "employee_profiles" DROP CONSTRAINT "employee_profiles_userId_fkey";

-- DropForeignKey
ALTER TABLE "enrollments" DROP CONSTRAINT "enrollments_courseId_fkey";

-- DropForeignKey
ALTER TABLE "enrollments" DROP CONSTRAINT "enrollments_userId_fkey";

-- DropForeignKey
ALTER TABLE "environments" DROP CONSTRAINT "environments_projectId_fkey";

-- DropForeignKey
ALTER TABLE "generated_blog_drafts" DROP CONSTRAINT "generated_blog_drafts_analysisId_fkey";

-- DropForeignKey
ALTER TABLE "generated_blog_drafts" DROP CONSTRAINT "generated_blog_drafts_createdById_fkey";

-- DropForeignKey
ALTER TABLE "generated_blog_drafts" DROP CONSTRAINT "generated_blog_drafts_projectId_fkey";

-- DropForeignKey
ALTER TABLE "leads" DROP CONSTRAINT "leads_projectId_fkey";

-- DropForeignKey
ALTER TABLE "leave_requests" DROP CONSTRAINT "leave_requests_applicantId_fkey";

-- DropForeignKey
ALTER TABLE "leave_requests" DROP CONSTRAINT "leave_requests_decidedById_fkey";

-- DropForeignKey
ALTER TABLE "linked_tasks" DROP CONSTRAINT "linked_tasks_repositoryActivityId_fkey";

-- DropForeignKey
ALTER TABLE "linked_tasks" DROP CONSTRAINT "linked_tasks_taskId_fkey";

-- DropForeignKey
ALTER TABLE "module_progress" DROP CONSTRAINT "module_progress_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE "module_progress" DROP CONSTRAINT "module_progress_moduleId_fkey";

-- DropForeignKey
ALTER TABLE "pipeline_runs" DROP CONSTRAINT "pipeline_runs_pipelineId_fkey";

-- DropForeignKey
ALTER TABLE "pipelines" DROP CONSTRAINT "pipelines_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE "productivity_events" DROP CONSTRAINT "productivity_events_userId_fkey";

-- DropForeignKey
ALTER TABLE "quiz_attempts" DROP CONSTRAINT "quiz_attempts_enrollmentId_fkey";

-- DropForeignKey
ALTER TABLE "quiz_attempts" DROP CONSTRAINT "quiz_attempts_quizId_fkey";

-- DropForeignKey
ALTER TABLE "quiz_questions" DROP CONSTRAINT "quiz_questions_quizId_fkey";

-- DropForeignKey
ALTER TABLE "quizzes" DROP CONSTRAINT "quizzes_moduleId_fkey";

-- DropForeignKey
ALTER TABLE "releases" DROP CONSTRAINT "releases_createdBy_fkey";

-- DropForeignKey
ALTER TABLE "releases" DROP CONSTRAINT "releases_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE "repositories" DROP CONSTRAINT "repositories_createdBy_fkey";

-- DropForeignKey
ALTER TABLE "repositories" DROP CONSTRAINT "repositories_projectId_fkey";

-- DropForeignKey
ALTER TABLE "repository_activities" DROP CONSTRAINT "repository_activities_projectId_fkey";

-- DropForeignKey
ALTER TABLE "repository_activities" DROP CONSTRAINT "repository_activities_repositoryId_fkey";

-- DropForeignKey
ALTER TABLE "time_entries" DROP CONSTRAINT "time_entries_projectId_fkey";

-- DropForeignKey
ALTER TABLE "time_entries" DROP CONSTRAINT "time_entries_taskId_fkey";

-- DropForeignKey
ALTER TABLE "time_entries" DROP CONSTRAINT "time_entries_userId_fkey";

-- DropForeignKey
ALTER TABLE "timesheet_weeks" DROP CONSTRAINT "timesheet_weeks_approvedBy_fkey";

-- DropForeignKey
ALTER TABLE "timesheet_weeks" DROP CONSTRAINT "timesheet_weeks_userId_fkey";

-- DropForeignKey
ALTER TABLE "universal_weight_sets" DROP CONSTRAINT "universal_weight_sets_updatedBy_fkey";

-- DropIndex
DROP INDEX "tasks_skillId_idx";

-- AlterTable
ALTER TABLE "daily_updates" DROP COLUMN "mood";

-- AlterTable
ALTER TABLE "users" DROP COLUMN "legalName",
DROP COLUMN "onboardingCompletedAt",
DROP COLUMN "onboardingRequired";

-- DropTable
DROP TABLE "ai_analysis_results";

-- DropTable
DROP TABLE "clock_sessions";

-- DropTable
DROP TABLE "cms_blogs";

-- DropTable
DROP TABLE "cms_content_projects";

-- DropTable
DROP TABLE "cms_media_assets";

-- DropTable
DROP TABLE "cms_templates";

-- DropTable
DROP TABLE "content_engine_searches";

-- DropTable
DROP TABLE "course_documents";

-- DropTable
DROP TABLE "course_modules";

-- DropTable
DROP TABLE "courses";

-- DropTable
DROP TABLE "deployments";

-- DropTable
DROP TABLE "device_app_activity";

-- DropTable
DROP TABLE "device_enrollment_tokens";

-- DropTable
DROP TABLE "device_health_snapshots";

-- DropTable
DROP TABLE "device_installed_software";

-- DropTable
DROP TABLE "device_missing_patches";

-- DropTable
DROP TABLE "device_risk_alerts";

-- DropTable
DROP TABLE "devices";

-- DropTable
DROP TABLE "document_signatures";

-- DropTable
DROP TABLE "employee_productivity_scores";

-- DropTable
DROP TABLE "employee_profiles";

-- DropTable
DROP TABLE "enrollments";

-- DropTable
DROP TABLE "environments";

-- DropTable
DROP TABLE "generated_blog_drafts";

-- DropTable
DROP TABLE "github_webhook_events";

-- DropTable
DROP TABLE "leads";

-- DropTable
DROP TABLE "leave_requests";

-- DropTable
DROP TABLE "linked_tasks";

-- DropTable
DROP TABLE "module_progress";

-- DropTable
DROP TABLE "pipeline_runs";

-- DropTable
DROP TABLE "pipelines";

-- DropTable
DROP TABLE "productivity_events";

-- DropTable
DROP TABLE "quiz_attempts";

-- DropTable
DROP TABLE "quiz_questions";

-- DropTable
DROP TABLE "quizzes";

-- DropTable
DROP TABLE "releases";

-- DropTable
DROP TABLE "repositories";

-- DropTable
DROP TABLE "repository_activities";

-- DropTable
DROP TABLE "time_entries";

-- DropTable
DROP TABLE "timesheet_weeks";

-- DropTable
DROP TABLE "universal_weight_sets";

-- DropEnum
DROP TYPE "AppCategory";

-- DropEnum
DROP TYPE "CmsBlogStatus";

-- DropEnum
DROP TYPE "CmsTemplateType";

-- DropEnum
DROP TYPE "CourseStatus";

-- DropEnum
DROP TYPE "DeploymentStatus";

-- DropEnum
DROP TYPE "DeviceAlertSeverity";

-- DropEnum
DROP TYPE "DeviceAlertType";

-- DropEnum
DROP TYPE "DeviceEnrollmentStatus";

-- DropEnum
DROP TYPE "DevicePlatform";

-- DropEnum
DROP TYPE "DevicePowerState";

-- DropEnum
DROP TYPE "DeviceRiskLevel";

-- DropEnum
DROP TYPE "EnvironmentStatus";

-- DropEnum
DROP TYPE "EnvironmentType";

-- DropEnum
DROP TYPE "GitProvider";

-- DropEnum
DROP TYPE "LeadStatus";

-- DropEnum
DROP TYPE "LeaveStatus";

-- DropEnum
DROP TYPE "LeaveType";

-- DropEnum
DROP TYPE "Mood";

-- DropEnum
DROP TYPE "PipelineStatus";

-- DropEnum
DROP TYPE "ProductivityCadence";

-- DropEnum
DROP TYPE "ProductivitySignal";

-- DropEnum
DROP TYPE "QuestionType";

-- DropEnum
DROP TYPE "RepositoryActivityType";

-- DropEnum
DROP TYPE "ScoreBand";

-- DropEnum
DROP TYPE "SelfRole";

-- DropEnum
DROP TYPE "TimesheetStatus";

