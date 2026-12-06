export type ContentOwnerTypeDto = 'course' | 'module' | 'lab';
export type ContentResourceRoleDto = 'deck' | 'video' | 'attachment';

/** Stored file behind a content resource (admin view: the R2 object key is shown). */
export interface ContentResourceFileDto {
  fileId: number;
  key: string | null;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
}

/** Admin view of one resource attached to a course, module or lab. */
export interface ContentResourceDto {
  resourceId: number;
  role: ContentResourceRoleDto;
  title: string;
  sortOrder: number;
  file: ContentResourceFileDto;
}

/** Learner view of a course resource: presigned URLs, de-duplicated by file. */
export interface CourseLearnerResourceDto {
  fileId: number;
  role: ContentResourceRoleDto;
  /** `course` for course-owned rows, `module` for module-owned rows. */
  scope: 'course' | 'module';
  moduleId: number | null;
  moduleTitle: string | null;
  title: string;
  fileName: string;
  mimeType: string | null;
  url: string;
  downloadUrl: string;
  expiresAt: string;
}

export interface CourseLearnerResourcesDto {
  courseId: number;
  resources: CourseLearnerResourceDto[];
}

/** Deck chosen for a lab by the precedence lab > module > course. */
export interface LabDeckDto {
  fileId: number;
  title: string;
  source: 'lab' | 'module' | 'course';
}

export interface LabResourcesDto {
  deck: LabDeckDto | null;
  hasWalkthrough: boolean;
}

/** Lab image (toolchain container image) as the admin sees it. */
export interface LabImageDto {
  imageId: number;
  name: string;
  reference: string;
  toolchain: string;
  description: string | null;
  shellUser: 'student' | 'root';
  exposedPorts: Array<{ port: number; label: string }>;
  requiresSysbox: boolean;
  defaultCpu: number;
  defaultRamMb: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LabImageSyncResultDto {
  total: number;
  created: number;
  updated: number;
  deactivated: number;
  images: LabImageDto[];
}
