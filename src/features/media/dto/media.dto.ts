export type MediaUsageOwnerType = 'course' | 'module' | 'lab' | 'lesson';

export interface MediaUsageDto {
  ownerType: MediaUsageOwnerType;
  ownerId: number;
  ownerTitle: string | null;
  role: 'deck' | 'video' | 'attachment';
}

export interface MediaFileDto {
  fileId: number;
  key: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
  updatedAt: string;
  usageCount: number;
}

/** Listing entry for an object that exists in R2 but has no `files` row yet. */
export interface MediaUnsyncedObjectDto {
  fileId: null;
  key: string;
  fileName: string;
  mimeType: null;
  sizeBytes: number;
  updatedAt: string | null;
  usageCount: 0;
}

export interface MediaFolderListingDto {
  prefix: string;
  folders: string[];
  files: (MediaFileDto | MediaUnsyncedObjectDto)[];
}

export interface MediaListResultDto {
  items: MediaFileDto[];
  page: number;
  pageSize: number;
  total: number;
}

export interface MediaSyncResultDto {
  prefix: string;
  scanned: number;
  created: number;
  updated: number;
  removed: number;
  /** Rows whose object is missing from R2 but kept because they are still in use. */
  missingInUse: number;
  /** Objects whose key is not storable (see media.validator) and were ignored. */
  skipped: number;
}

export type MediaUploadInitDto =
  | { mode: 'single'; url: string; headers: Record<string, string> }
  | {
      mode: 'multipart';
      uploadId: string;
      partSize: number;
      parts: { partNumber: number; url: string }[];
    };

export interface MediaUploadCompleteInput {
  key: string;
  uploadId?: string;
  parts?: { partNumber: number; etag: string }[];
  replaceFileId?: number;
}

export interface MediaActor {
  userId: number;
}
