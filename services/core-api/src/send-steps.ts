/** How long the steps of one send took, logged as one line with the job id and numbers only. */
export const stepTimer = () => {
  const started = Date.now();
  const ms: Record<string, number> = {};
  return {
    time: async <T>(step: "bot" | "consent" | "thread" | "depth" | "reserve" | "message", work: Promise<T>): Promise<T> => {
      const from = Date.now();
      try {
        return await work;
      } finally {
        ms[step] = Date.now() - from;
      }
    },
    log: (jobId: string): void => {
      console.info(JSON.stringify({ event: "send.steps", jobId, total: Date.now() - started, ...ms }));
    },
  };
};

export type StepTimer = ReturnType<typeof stepTimer>;
