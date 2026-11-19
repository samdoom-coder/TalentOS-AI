-- Recruiter-configurable AI interviewer persona + voice for AI interviews.
ALTER TABLE "Interview" ADD COLUMN "interviewerName" TEXT;
ALTER TABLE "Interview" ADD COLUMN "persona" TEXT;
ALTER TABLE "Interview" ADD COLUMN "voiceLanguage" TEXT;
ALTER TABLE "Interview" ADD COLUMN "voiceSpeaker" TEXT;
