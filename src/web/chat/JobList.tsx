import { useEffect } from "react";
import { hasJob, type Job } from "../model/jobs.ts";
import { JobCard, JobFocusContext, type JobFocus } from "./JobCard.tsx";

// 右のバーに並べる仕事のカード。新しい仕事を上にする。
export function JobList({ jobs, focus }: { jobs: Job[]; focus: JobFocus }) {
  const { jobId, request } = focus;
  const present = jobId !== undefined && jobs.some((job) => hasJob(job, jobId));
  useEffect(() => {
    if (!present) return;
    const timer = setTimeout(() => document.getElementById(`job-${jobId}`)?.scrollIntoView({ block: "start", behavior: "instant" }), 120);
    return () => clearTimeout(timer);
  }, [present, jobId, request]);
  if (jobs.length === 0) return null;
  return (
    <JobFocusContext value={focus}>
      <div data-part="job-list" className="flex flex-col gap-2 p-2">
        {jobs.toReversed().map((job) => (
          <JobCard key={job.jobId} job={job} />
        ))}
      </div>
    </JobFocusContext>
  );
}
