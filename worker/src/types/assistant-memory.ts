export type AssistantMemory = {
  userId: string;
  memoryId: string;
  content: string;
  core: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type AssistantMemoryInput = {
  content: string;
  core: boolean;
};
