import {
  Novel,
  Chapter,
  StoryBible,
  Character,
  WorldBuildingItem,
  TimelineEvent,
  ResearchItem,
  CanonFact,
  PlotThread,
  StyleProfile,
  Conversation,
  ProjectFile,
} from '../../types';
import { StorageService, createEmptyStoryGuide } from '../../db/storage';
import { getGoogleDriveAccessToken, clearGoogleDriveAccessToken } from './googleDriveAuth';

export interface StorageAdapterCapabilities {
  read: boolean;
  search: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
  offlineAvailable: boolean;
  remoteAvailable: boolean;
}

export interface StorageAdapter {
  providerId: 'indexeddb' | 'google-drive' | 'onedrive' | 'dropbox';
  providerName: string;
  capabilities: StorageAdapterCapabilities;
  listProjects(): Promise<Novel[]>;
  getProject(projectId: string): Promise<Novel | null>;
  saveProject(novel: Novel): Promise<void>;
  getChapters(projectId: string): Promise<Chapter[]>;
  saveChapters(projectId: string, chapters: Chapter[]): Promise<void>;
  getStoryBible(projectId: string): Promise<StoryBible>;
  saveStoryBible(bible: StoryBible): Promise<void>;
}

export class IndexedDBAdapter implements StorageAdapter {
  providerId = 'indexeddb' as const;
  providerName = 'Local Browser IndexedDB';
  capabilities: StorageAdapterCapabilities = {
    read: true,
    search: true,
    create: true,
    update: true,
    delete: true,
    offlineAvailable: true,
    remoteAvailable: false,
  };

  async listProjects(): Promise<Novel[]> {
    await StorageService.ensureInitialized();
    return StorageService.getNovels();
  }

  async getProject(projectId: string): Promise<Novel | null> {
    await StorageService.ensureInitialized();
    return StorageService.getNovels().find((n) => n.id === projectId) || null;
  }

  async saveProject(novel: Novel): Promise<void> {
    await StorageService.ensureInitialized();
    const novels = StorageService.getNovels();
    const idx = novels.findIndex((n) => n.id === novel.id);
    if (idx >= 0) {
      novels[idx] = novel;
    } else {
      novels.push(novel);
    }
    await StorageService.saveNovels(novels);
  }

  async getChapters(projectId: string): Promise<Chapter[]> {
    await StorageService.ensureInitialized();
    return StorageService.getChapters(projectId);
  }

  async saveChapters(projectId: string, chapters: Chapter[]): Promise<void> {
    await StorageService.ensureInitialized();
    await StorageService.saveChapters(projectId, chapters);
  }

  async getStoryBible(projectId: string): Promise<StoryBible> {
    await StorageService.ensureInitialized();
    return StorageService.getStoryBible(projectId);
  }

  async saveStoryBible(bible: StoryBible): Promise<void> {
    await StorageService.ensureInitialized();
    await StorageService.saveStoryBible(bible);
  }
}

export interface DriveProjectBundle {
  schemaVersion: 3;
  format: 'novel-agent-byos-v1' | 'ai-novel-studio-byos-v1';
  updatedAt: number;
  novel: Novel;
  storyBible: StoryBible;
  chapters: Chapter[];
  characters?: Character[];
  world?: WorldBuildingItem[];
  timeline?: TimelineEvent[];
  research?: ResearchItem[];
  canonFacts?: CanonFact[];
  plotThreads?: PlotThread[];
  styleProfile?: StyleProfile;
  conversations?: Conversation[];
  projectFiles?: ProjectFile[];
}

export interface DriveFileSummary {
  fileId: string;
  name: string;
  modifiedTime?: string;
  projectId: string;
  title: string;
  updatedAt?: number;
}

export interface DriveWriteOptions {
  expectedRemoteUpdatedAt?: number;
  forceOverwrite?: boolean;
}

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const BYOS_FOLDER_NAME = 'Novel Agent (BYOS)';
const LEGACY_BYOS_FOLDER_NAME = 'AI Novel Studio (BYOS)';

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export class GoogleDriveAdapter implements StorageAdapter {
  providerId = 'google-drive' as const;
  providerName = 'Google Drive (Optional BYOS)';
  capabilities: StorageAdapterCapabilities = {
    read: true,
    search: true,
    create: true,
    update: true,
    delete: true,
    offlineAvailable: false,
    remoteAvailable: true,
  };

  private accessToken: string | null = null;
  private folderId: string | null = null;

  constructor(accessToken?: string) {
    if (accessToken) this.accessToken = accessToken;
  }

  setAccessToken(token: string | null) {
    this.accessToken = token;
    if (!token) this.folderId = null;
  }

  private requireToken(): string {
    const token = this.accessToken || getGoogleDriveAccessToken();
    if (!token) {
      throw new Error('Google Drive is not connected. Sign in with Google to authorize Drive BYOS access.');
    }
    return token;
  }

  private async driveFetch(url: string, init?: RequestInit): Promise<Response> {
    const token = this.requireToken();
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.headers || {}),
      },
    });
    if (res.status === 401) {
      this.accessToken = null;
      clearGoogleDriveAccessToken();
      throw new Error('Google Drive authorization expired or revoked (401). Please sign in again.');
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const scrubbed = errBody.replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]');
      throw new Error(`Google Drive API error (${res.status}): ${scrubbed.slice(0, 200) || res.statusText}`);
    }
    return res;
  }

  private projectFileName(projectId: string): string {
    return `novel-agent-project-${projectId}.json`;
  }

  private legacyProjectFileName(projectId: string): string {
    return `ai-novel-project-${projectId}.json`;
  }

  async ensureFolderId(): Promise<string> {
    if (this.folderId) return this.folderId;
    const primary = escapeDriveQueryLiteral(BYOS_FOLDER_NAME);
    const legacy = escapeDriveQueryLiteral(LEGACY_BYOS_FOLDER_NAME);
    const q = encodeURIComponent(
      `(name = '${primary}' or name = '${legacy}') and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const listRes = await this.driveFetch(`${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name)&spaces=drive`);
    const listJson = (await listRes.json()) as { files?: Array<{ id: string; name: string }> };
    if (listJson.files && listJson.files.length > 0) {
      const preferred = listJson.files.find((f) => f.name === BYOS_FOLDER_NAME) || listJson.files[0];
      this.folderId = preferred.id;
      return this.folderId;
    }

    const createRes = await this.driveFetch(`${DRIVE_API_BASE}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: BYOS_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });
    const created = (await createRes.json()) as { id: string };
    this.folderId = created.id;
    return created.id;
  }

  private async findProjectFileId(projectId: string): Promise<string | null> {
    const primary = escapeDriveQueryLiteral(this.projectFileName(projectId));
    const legacy = escapeDriveQueryLiteral(this.legacyProjectFileName(projectId));
    const q = encodeURIComponent(`(name = '${primary}' or name = '${legacy}') and trashed = false`);
    const res = await this.driveFetch(`${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name,modifiedTime)&spaces=drive`);
    const data = (await res.json()) as { files?: Array<{ id: string; name: string }> };
    const preferred =
      data.files?.find((f) => f.name === this.projectFileName(projectId)) || data.files?.[0];
    return preferred?.id || null;
  }

  async readProjectBundle(projectId: string): Promise<DriveProjectBundle | null> {
    const fileId = await this.findProjectFileId(projectId);
    if (!fileId) return null;
    const res = await this.driveFetch(`${DRIVE_API_BASE}/files/${fileId}?alt=media`);
    const bundle = (await res.json().catch(() => null)) as DriveProjectBundle | null;
    if (!bundle || typeof bundle !== 'object' || !bundle.novel?.id || !bundle.storyBible) {
      return null;
    }
    return bundle;
  }

  async writeProjectBundle(
    bundle: DriveProjectBundle,
    options?: DriveWriteOptions
  ): Promise<{ fileId: string; updatedAt: number }> {
    const existingFileId = await this.findProjectFileId(bundle.novel.id);

    if (
      existingFileId &&
      options?.expectedRemoteUpdatedAt !== undefined &&
      !options?.forceOverwrite
    ) {
      const existingRes = await this.driveFetch(`${DRIVE_API_BASE}/files/${existingFileId}?alt=media`);
      const existingBundle = (await existingRes.json().catch(() => null)) as DriveProjectBundle | null;
      if (existingBundle && existingBundle.updatedAt > options.expectedRemoteUpdatedAt) {
        throw new Error(
          `BYOS_CONFLICT: Google Drive has a newer snapshot (${new Date(existingBundle.updatedAt).toISOString()}) than expected. Pull latest or explicitly overwrite.`
        );
      }
    }

    const updatedAt = Date.now();
    const payload = JSON.stringify({
      ...bundle,
      schemaVersion: 3,
      format: 'novel-agent-byos-v1',
      updatedAt,
    });

    if (existingFileId) {
      const patchRes = await this.driveFetch(
        `${DRIVE_UPLOAD_BASE}/files/${existingFileId}?uploadType=media&fields=id`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }
      );
      const updated = (await patchRes.json()) as { id?: string };
      return { fileId: updated.id || existingFileId, updatedAt };
    }

    const folderId = await this.ensureFolderId();
    const boundary = `novel_agent_byos_${Date.now()}`;
    const metadata = JSON.stringify({
      name: this.projectFileName(bundle.novel.id),
      mimeType: 'application/json',
      parents: [folderId],
    });
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payload}\r\n` +
      `--${boundary}--`;

    const createRes = await this.driveFetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody,
    });
    const created = (await createRes.json()) as { id: string };
    return { fileId: created.id, updatedAt };
  }

  async listDriveProjectFiles(): Promise<DriveFileSummary[]> {
    const q = encodeURIComponent(
      "(name contains 'novel-agent-project-' or name contains 'ai-novel-project-') and mimeType = 'application/json' and trashed = false"
    );
    const res = await this.driveFetch(
      `${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&spaces=drive`
    );
    const data = (await res.json()) as { files?: Array<{ id: string; name: string; modifiedTime?: string }> };
    const files = Array.isArray(data.files) ? data.files : [];
    const summaries: DriveFileSummary[] = [];

    for (const file of files) {
      const contentRes = await this.driveFetch(`${DRIVE_API_BASE}/files/${file.id}?alt=media`).catch(() => null);
      if (!contentRes) continue;
      const parsed = (await contentRes.json().catch(() => null)) as DriveProjectBundle | null;
      if (parsed?.novel?.id) {
        summaries.push({
          fileId: file.id,
          name: file.name,
          modifiedTime: file.modifiedTime,
          projectId: parsed.novel.id,
          title: parsed.novel.title || file.name,
          updatedAt: parsed.updatedAt,
        });
      }
    }
    return summaries;
  }

  async deleteProjectFile(projectId: string): Promise<boolean> {
    const fileId = await this.findProjectFileId(projectId);
    if (!fileId) return false;
    await this.driveFetch(`${DRIVE_API_BASE}/files/${fileId}`, { method: 'DELETE' });
    return true;
  }

  async listProjects(): Promise<Novel[]> {
    const q = encodeURIComponent(
      "(name contains 'novel-agent-project-' or name contains 'ai-novel-project-') and mimeType = 'application/json' and trashed = false"
    );
    const res = await this.driveFetch(`${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name,modifiedTime)&spaces=drive`);
    const data = (await res.json()) as { files?: Array<{ id: string; name: string }> };
    const files = Array.isArray(data.files) ? data.files : [];
    const projects: Novel[] = [];
    for (const f of files) {
      const fileRes = await this.driveFetch(`${DRIVE_API_BASE}/files/${f.id}?alt=media`).catch(() => null);
      if (!fileRes) continue;
      const bundle = (await fileRes.json().catch(() => null)) as DriveProjectBundle | null;
      if (bundle?.novel?.id) projects.push(bundle.novel);
    }
    return projects;
  }

  async getProject(projectId: string): Promise<Novel | null> {
    const bundle = await this.readProjectBundle(projectId);
    return bundle?.novel || null;
  }

  async saveProject(novel: Novel): Promise<void> {
    const existing = await this.readProjectBundle(novel.id);
    await this.writeProjectBundle({
      ...(existing || {}),
      schemaVersion: 3,
      format: 'novel-agent-byos-v1',
      updatedAt: Date.now(),
      novel,
      storyBible: existing?.storyBible || createEmptyStoryGuide(novel.id),
      chapters: existing?.chapters || [],
    });
  }

  async getChapters(projectId: string): Promise<Chapter[]> {
    const bundle = await this.readProjectBundle(projectId);
    return Array.isArray(bundle?.chapters) ? bundle.chapters : [];
  }

  async saveChapters(projectId: string, chapters: Chapter[]): Promise<void> {
    const existing = await this.readProjectBundle(projectId);
    if (!existing) {
      throw new Error(`Project "${projectId}" does not exist in Google Drive yet. Save the project first.`);
    }
    await this.writeProjectBundle({
      ...existing,
      chapters,
      updatedAt: Date.now(),
    });
  }

  async getStoryBible(projectId: string): Promise<StoryBible> {
    const bundle = await this.readProjectBundle(projectId);
    return bundle?.storyBible || createEmptyStoryGuide(projectId);
  }

  async saveStoryBible(bible: StoryBible): Promise<void> {
    const existing = await this.readProjectBundle(bible.novelId);
    if (!existing) {
      throw new Error(`Project "${bible.novelId}" does not exist in Google Drive yet. Save the project first.`);
    }
    await this.writeProjectBundle({
      ...existing,
      storyBible: bible,
      updatedAt: Date.now(),
    });
  }
}
