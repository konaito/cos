import { useEffect } from "react";
import { hasJob, runningFirst, type Job } from "../model/jobs.ts";
import { FocusedJobContext, JobCard } from "./JobCard.tsx";

// 右のバーに並べる仕事のカード。動いているものを上にし、その中と残りは新しい仕事を上にする。
export function JobList({ jobs, focusedJobId: jobId }: { jobs: Job[]; focusedJobId?: string }) {
  const present = jobId !== undefined && jobs.some((job) => hasJob(job, jobId));
  useEffect(() => {
    if (!present) return;
    const timer = setTimeout(() => document.getElementById(`job-${jobId}`)?.scrollIntoView({ block: "start", behavior: "instant" }), 120);
    return () => clearTimeout(timer);
  }, [present, jobId]);
  if (jobs.length === 0) return null;
  return (
    <FocusedJobContext value={jobId}>
      <div data-part="job-list" className="flex flex-col gap-2 p-2">
        {runningFirst(jobs.toReversed(), (job) => job.status).map((job) => (
          <JobCard key={job.jobId} job={job} />
        ))}
      </div>
    </FocusedJobContext>
  );
}
