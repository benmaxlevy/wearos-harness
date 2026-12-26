export type Memory = {
  userId: string;
  memoryId: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  recordedAt: string;
  sourceCaptureId: string | null;
  version: number;
};

export type MemoryMutationIdentity = {
  clientCaptureId: string;
  stepKey: string;
  fingerprint: string;
  notificationEventId?: string;
  extractionClaim?: { jobId: string; leaseToken: string };
  captureLeaseToken?: string;
};

export type MemoryInput = {
  title: string;
  content: string;
  tags: string[];
  recordedAt: string;
  sourceCaptureId?: string | null;
};

export type MemoryMutationResult = {
  memoryId: string;
  version: number;
  replayed: boolean;
  changed: boolean;
};

export type MemorySearchOptions = {
  tags?: string[];
  from?: string;
  to?: string;
  limit?: number;
};

export type MemorySearchResult = {
  memories: Memory[];
  degraded: boolean;
};
