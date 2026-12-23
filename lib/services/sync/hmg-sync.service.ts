// HMG Jira 프로젝트 동기화 (FEHG → AUTOWAY/MEMBERSHIP)

import { JiraIssue, JiraIssueCreatePayload } from '@/lib/types/jira';
import { SyncResult } from './types';
import { SyncLogger } from './logger';
import { mapFieldsForAutoway } from './field-mapper';
import { mapFieldsFromDb, getSyncProfileInfo } from './db-field-mapper';
import { SyncOptions } from './types';
import { syncStatusWithPath, syncStatusWithPathFromDb } from './transition-helper';
import { jira } from '@/lib/services/jira';
import { IGNITE_CUSTOM_FIELDS, HMG_CUSTOM_FIELDS, JIRA_ENDPOINTS } from '@/lib/constants/jira';
import { ensureTargetEpic } from './epic-resolver';
import { describeFetchError } from '@/lib/services/jira/client';
import { IssueRefResolver, ISSUE_REF_REPLACE_TARGETS } from './issue-ref-resolver';

const HMG_EPIC_LINK_FIELD = HMG_CUSTOM_FIELDS.EPIC_LINK;

/**
 * HMG 프로젝트별 이슈타입 ID 캐시
 * - 프로젝트마다 허용되는 이슈타입이 다름 (AUTOWAY: 작업/Task 등)
 */
const createIssueTypeIdCache: Map<string, string> = new Map();

/**
 * HMG 프로젝트별 선호 이슈타입 이름 (위에서부터 우선 매칭)
 */
const PREFERRED_ISSUETYPE_NAMES: Record<string, string[]> = {
  AUTOWAY: ['작업', 'Task', '업무', '스토리', 'Story', '버그', 'Bug'],
  MEMBERSHIP: ['작업', 'Task'],
};

const DEFAULT_PREFERRED_NAMES = [
  '작업',
  'Task',
  '업무',
  '스토리',
  'Story',
  '버그',
  'Bug',
];

/**
 * HMG 프로젝트 동기화 서비스
 * FEHG → AUTOWAY/MEMBERSHIP 동기화 담당
 */
export class HMGSyncService {
  /** 설명란 번호 대체용 (동기화 실행마다 orchestrator 가 설정) */
  private refResolver: IssueRefResolver | null = null;

  constructor(private logger: SyncLogger) {}

  setRefResolver(resolver: IssueRefResolver | null): void {
    this.refResolver = resolver;
  }

  private refResolverFor(targetProjectKey: string): IssueRefResolver | null {
    return this.refResolver && ISSUE_REF_REPLACE_TARGETS.has(targetProjectKey)
      ? this.refResolver
      : null;
  }

  /**
   * FEHG 부모 에픽이 있으면 대상 프로젝트의 동일 이름 에픽을 찾거나 신규 생성해서
   * mappedFields에 Epic Link(customfield_10014)를 주입.
   * 규칙: target summary = "[FE] " + FEHG 부모 summary ([FEHG]/[FE] 접두사는 제거 후 부착)
   */
  private async injectEpicLink(
    fehgTicket: JiraIssue,
    targetProjectKey: 'AUTOWAY' | 'MEMBERSHIP',
    mappedFields: Record<string, unknown>,
    syncProfileId?: string
  ): Promise<void> {
    const parent = fehgTicket.fields.parent;
    if (!parent?.key || !parent.fields?.summary) {
      return;
    }
    const epicKey = await ensureTargetEpic(
      { key: parent.key, summary: parent.fields.summary },
      targetProjectKey,
      this.logger,
      syncProfileId
    );
    if (epicKey) {
      mappedFields[HMG_EPIC_LINK_FIELD] = epicKey;
    }
  }

  private async resolveCreateIssueType(targetProjectKey: string): Promise<
    { id: string } | { name: string }
  > {
    // 이미 한번 찾았으면 재사용 (프로젝트별)
    const cached = createIssueTypeIdCache.get(targetProjectKey);
    if (cached) {
      return { id: cached };
    }

    const fallbackName =
      PREFERRED_ISSUETYPE_NAMES[targetProjectKey]?.[0] ?? '작업';

    try {
      const projectResult = await jira.hmg.getProject(targetProjectKey);
      const projectData = projectResult.success ? projectResult.data : null;

      // Jira /project/{key} 응답에는 issueTypes가 포함됨(타입 정의엔 빠져있어서 any 캐스팅)
      const issueTypes = (projectData as unknown as { issueTypes?: unknown })
        ?.issueTypes as Array<{
        id: string;
        name: string;
        subtask?: boolean;
      }> | null;

      if (!issueTypes || issueTypes.length === 0) {
        this.logger.warning(
          `${targetProjectKey}: 프로젝트 issueTypes 조회 실패(비어있음) → issuetype name으로 fallback ("${fallbackName}")`
        );
        return { name: fallbackName };
      }

      const nonSubtaskTypes = issueTypes.filter((t) => !t.subtask);
      const preferredNames =
        PREFERRED_ISSUETYPE_NAMES[targetProjectKey] ?? DEFAULT_PREFERRED_NAMES;

      // 선호 이름 순서대로 매칭 (먼저 나오는 게 더 우선)
      let preferred: typeof nonSubtaskTypes[number] | undefined;
      for (const name of preferredNames) {
        preferred = nonSubtaskTypes.find((t) => t.name === name);
        if (preferred) break;
      }

      const chosen = preferred ?? nonSubtaskTypes[0] ?? issueTypes[0];

      createIssueTypeIdCache.set(targetProjectKey, chosen.id);
      this.logger.info(
        `${targetProjectKey}: issuetype 선택 → "${chosen.name}" (id=${chosen.id})`
      );
      return { id: chosen.id };
    } catch (e) {
      this.logger.warning(
        `${targetProjectKey}: issuetype 조회 중 예외 → name fallback ("${fallbackName}") - ${
          e instanceof Error ? e.message : String(e)
        }`
      );
      return { name: fallbackName };
    }
  }

  /**
   * FEHG 티켓을 AUTOWAY로 동기화
   */
  async syncTicket(
    fehgTicket: JiraIssue,
    assigneeAccountId: string,
    teamUsers?: SyncOptions['teamUsers'],
    syncProfileId?: string
  ): Promise<SyncResult | null> {
    try {
      // DB 기반: 프로필에서 link_field와 target project 조회
      const profileInfo = syncProfileId ? await getSyncProfileInfo(syncProfileId) : null;
      const linkFieldId = profileInfo?.linkField || IGNITE_CUSTOM_FIELDS.HMG_JIRA_LINK;
      const targetProjectKey = profileInfo?.targetProjectKey || 'AUTOWAY';

      const customFields = fehgTicket.fields;
      const rawLink = customFields[linkFieldId];
      const hmgLinkField =
        typeof rawLink === 'string'
          ? rawLink.trim()
          : Array.isArray(rawLink)
            ? rawLink[0]
              ? String(rawLink[0]).trim()
              : ''
            : rawLink && typeof rawLink === 'object' && 'value' in rawLink
              ? String((rawLink as { value?: unknown }).value ?? '').trim()
              : '';

      if (hmgLinkField) {
        this.logger.info(
          `${fehgTicket.key}: ${linkFieldId} 감지됨 → ${hmgLinkField}`
        );
      } else {
        this.logger.info(
          `${fehgTicket.key}: ${linkFieldId} 비어 있음 → 신규 생성`
        );
      }

      // link field 확인 및 분기
      const targetKeyPattern = new RegExp(`${targetProjectKey}-\\d+`);
      if (!hmgLinkField || !targetKeyPattern.test(hmgLinkField)) {
        return await this.createAndLinkAutowayTicket(
          fehgTicket,
          assigneeAccountId,
          teamUsers,
          syncProfileId,
          profileInfo
        );
      }

      // 기존 티켓 업데이트 플로우
      const match = hmgLinkField.match(new RegExp(`(${targetProjectKey}-\\d+)`));
      const targetKey = match ? match[1] : null;
      if (!targetKey) {
        this.logger.warning(
          `${fehgTicket.key}: ${targetProjectKey} 키 추출 실패 (${hmgLinkField}) - 신규 생성`
        );
        return await this.createAndLinkAutowayTicket(
          fehgTicket,
          assigneeAccountId,
          teamUsers,
          syncProfileId,
          profileInfo
        );
      }

      return await this.updateAutowayTicket(
        fehgTicket,
        targetKey,
        assigneeAccountId,
        teamUsers,
        syncProfileId,
        profileInfo
      );
    } catch (error) {
      const errorMessage =
        describeFetchError(error);
      this.logger.error(
        `${fehgTicket.key}: AUTOWAY 동기화 실패 - ${errorMessage}`
      );
      return null;
    }
  }

  /**
   * AUTOWAY 티켓 신규 생성 및 FEHG에 링크
   */
  private async createAndLinkAutowayTicket(
    fehgTicket: JiraIssue,
    assigneeAccountId: string,
    teamUsers?: SyncOptions['teamUsers'],
    syncProfileId?: string,
    profileInfo?: { linkField: string | null; sourceLinkField?: string | null; targetProjectKey: string; targetInstance: string } | null
  ): Promise<SyncResult> {
    const targetProjectKey = profileInfo?.targetProjectKey || 'AUTOWAY';
    const linkFieldId = profileInfo?.linkField || IGNITE_CUSTOM_FIELDS.HMG_JIRA_LINK;

    try {
      this.logger.info(`${fehgTicket.key}: ${targetProjectKey} 티켓 생성 시작...${syncProfileId ? ' (DB 매핑)' : ''}`);

      // 1. 필드 매핑 (DB 기반 또는 하드코딩)
      const mappedFields = syncProfileId
        ? (await mapFieldsFromDb(fehgTicket, syncProfileId, targetProjectKey, teamUsers, 'create')).fields
        : await mapFieldsForAutoway(
            fehgTicket,
            assigneeAccountId,
            teamUsers,
            targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP'
          );

      // 1-1. 부모 에픽 주입 (FEHG 부모 에픽이 있으면 대상 측 에픽 매칭/생성/상태동기화)
      await this.injectEpicLink(
        fehgTicket,
        targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        mappedFields,
        syncProfileId
      );

      // 1-2. 설명란의 소스 티켓 번호/링크를 대상 티켓 번호/링크로 대체 (FEHG-5193)
      const refResolver = this.refResolverFor(targetProjectKey);
      const originalDescription = mappedFields.description;
      let unresolvedRefs: string[] = [];
      if (refResolver && originalDescription) {
        const rewritten = await refResolver.rewrite(fehgTicket.key, null, originalDescription);
        mappedFields.description = rewritten.description;
        unresolvedRefs = rewritten.unresolved;
      }

      const autowayIssueType = await this.resolveCreateIssueType(targetProjectKey);

      // 2. 소스 링크 필드 병합
      const sourceLinkFields = this.getSourceLinkFields(fehgTicket.key, profileInfo);

      // 3. 티켓 생성
      const createPayload: JiraIssueCreatePayload = {
        fields: {
          project: { key: targetProjectKey },
          issuetype: autowayIssueType,
          summary: fehgTicket.fields.summary,
          ...mappedFields,
          ...sourceLinkFields,
          ...(targetProjectKey === 'MEMBERSHIP' && {
            [HMG_CUSTOM_FIELDS.TASK_TYPE]: { value: 'Development' },
          }),
        },
      };

      const createResult = await jira.hmg.createIssue(createPayload);

      if (!createResult.success || !createResult.data) {
        const errorDetails = (
          createResult as { details?: unknown; error?: string }
        ).details;
        if (errorDetails) {
          this.logger.error(
            `${fehgTicket.key}: Jira API 에러 상세 → ${JSON.stringify(errorDetails)}`
          );
        }
        throw new Error(createResult.error || `${targetProjectKey} 티켓 생성 실패`);
      }

      const createdKey = createResult.data.key;
      this.logger.success(`${createdKey}: ${targetProjectKey} 티켓 생성 완료`);

      // 3-1. 새 짝 기록 + 자기 참조·같은 실행 참조는 실행 끝 후처리로 넘김
      if (refResolver) {
        refResolver.remember(fehgTicket.key, createdKey);
        refResolver.markPendingIfNeeded(fehgTicket.key, createdKey, originalDescription, unresolvedRefs);
      }

      // 4. FEHG 티켓의 link field에 URL 저장
      const targetUrl = `${JIRA_ENDPOINTS.HMG}/browse/${createdKey}`;
      const linkResult = await jira.ignite.updateIssueFields(fehgTicket.key, {
        [linkFieldId]: targetUrl,
      });

      if (!linkResult.success) {
        this.logger.warning(
          `${fehgTicket.key}: ${targetProjectKey} 링크 저장 실패 (티켓은 생성됨)`
        );
      } else {
        this.logger.success(`${fehgTicket.key}: ${targetProjectKey} 링크 저장 완료`);
      }

      // 5. 상태 동기화
      await this.syncAutowayStatus(fehgTicket, createdKey, syncProfileId);

      return {
        fehgKey: fehgTicket.key,
        targetKey: createdKey,
        targetProject: targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        success: true,
        message: '신규 생성 및 동기화 완료',
        isNewlyCreated: true,
      };
    } catch (error) {
      const errorMessage =
        describeFetchError(error);
      this.logger.error(
        `${fehgTicket.key}: ${targetProjectKey} 생성 실패 - ${errorMessage}`
      );

      return {
        fehgKey: fehgTicket.key,
        targetKey: '',
        targetProject: targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * 기존 AUTOWAY 티켓 업데이트
   */
  private async updateAutowayTicket(
    fehgTicket: JiraIssue,
    targetKey: string,
    assigneeAccountId: string,
    teamUsers?: SyncOptions['teamUsers'],
    syncProfileId?: string,
    profileInfo?: { targetProjectKey: string; linkField?: string | null; sourceLinkField?: string | null } | null
  ): Promise<SyncResult> {
    const targetProjectKey = profileInfo?.targetProjectKey || 'AUTOWAY';

    try {
      this.logger.info(`${targetKey}: 업데이트 시작...${syncProfileId ? ' (DB 매핑)' : ''}`);

      // 1. 필드 매핑 (DB 기반 또는 하드코딩)
      const clearCtx = {
        linkField: profileInfo?.linkField,
        sourceLinkField: profileInfo?.sourceLinkField,
      };
      const { fields: mappedFields, cleared } = syncProfileId
        ? await mapFieldsFromDb(fehgTicket, syncProfileId, targetProjectKey, teamUsers, 'update', clearCtx)
        : { fields: await mapFieldsForAutoway(
            fehgTicket,
            assigneeAccountId,
            teamUsers,
            targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP'
          ), cleared: [] };

      // 1-1. 부모 에픽 주입 (FEHG 부모 에픽이 있으면 대상 측 에픽 매칭/생성/상태동기화)
      await this.injectEpicLink(
        fehgTicket,
        targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        mappedFields,
        syncProfileId
      );

      // 1-2. 설명란의 소스 티켓 번호/링크를 대상 티켓 번호/링크로 대체 (FEHG-5193)
      //      설명란은 업데이트 때마다 소스 원문으로 덮어써지므로 여기서도 반드시 변환
      const refResolver = this.refResolverFor(targetProjectKey);
      const originalDescription = mappedFields.description;
      if (refResolver && originalDescription) {
        const rewritten = await refResolver.rewrite(fehgTicket.key, targetKey, originalDescription);
        mappedFields.description = rewritten.description;
        refResolver.markPendingIfNeeded(fehgTicket.key, targetKey, originalDescription, rewritten.unresolved);
      }

      // 2. 소스 링크 필드 병합
      const sourceLinkFields = this.getSourceLinkFields(fehgTicket.key, profileInfo);
      const allFields = { ...mappedFields, ...sourceLinkFields };

      // 3. 필드 매핑 로그
      const clearedLog = cleared.length > 0 ? ` / 비워질 필드: ${cleared.join(', ')}` : '';
      this.logger.info(
        `${targetKey}: 업데이트 필드 → ${JSON.stringify(Object.keys(allFields))}${clearedLog}`
      );

      // 4. 필드 업데이트
      const updateResult = await jira.hmg.updateIssue(targetKey, {
        fields: allFields,
      });

      if (!updateResult.success) {
        const errorDetails = (
          updateResult as { details?: unknown; error?: string }
        ).details;
        if (errorDetails) {
          this.logger.error(
            `${targetKey}: Jira API 에러 상세 → ${JSON.stringify(errorDetails)}`
          );
        }
        throw new Error(updateResult.error || '필드 업데이트 실패');
      }

      this.logger.success(`${targetKey}: 필드 업데이트 완료`);

      // 5. 상태 동기화
      await this.syncAutowayStatus(fehgTicket, targetKey, syncProfileId);

      return {
        fehgKey: fehgTicket.key,
        targetKey,
        targetProject: targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        success: true,
        message: '동기화 완료',
        isNewlyCreated: false,
        clearedFields: cleared.length > 0 ? cleared : undefined,
      };
    } catch (error) {
      const errorMessage =
        describeFetchError(error);
      this.logger.error(`${targetKey}: 업데이트 실패 - ${errorMessage}`);

      return {
        fehgKey: fehgTicket.key,
        targetKey,
        targetProject: targetProjectKey as 'AUTOWAY' | 'MEMBERSHIP',
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * 소스 티켓 키 필드를 반환 (mappedFields에 병합용)
   * - URL 대신 티켓 키 텍스트 저장 (대상 프로젝트 권한만 있는 사용자도 값 확인 가능)
   */
  private getSourceLinkFields(
    fehgKey: string,
    profileInfo?: { sourceLinkField?: string | null } | null
  ): Record<string, string> {
    const sourceLinkField = profileInfo?.sourceLinkField;
    if (!sourceLinkField) return {};
    return { [sourceLinkField]: fehgKey };
  }

  /**
   * AUTOWAY 티켓 상태 동기화 (동적 경로 탐색 사용)
   */
  private async syncAutowayStatus(
    fehgTicket: JiraIssue,
    targetKey: string,
    syncProfileId?: string
  ): Promise<void> {
    const fehgStatusId = fehgTicket.fields.status?.id;
    if (!fehgStatusId) return;

    try {
      // 1. 현재 타겟 티켓의 상태 조회
      const targetIssue = await jira.hmg.getIssue(targetKey);
      if (!targetIssue.success || !targetIssue.data) {
        this.logger.warning(`${targetKey}: 상태 조회 실패 - 상태 동기화 스킵`);
        return;
      }

      const currentStatusId = targetIssue.data.fields.status?.id;
      if (!currentStatusId) {
        this.logger.warning(`${targetKey}: 현재 상태 ID 없음 - 상태 동기화 스킵`);
        return;
      }

      // 2. DB 기반 또는 하드코딩 상태 동기화
      const executeTransitionFn = async (issueKey: string, transitionId: string) => {
        return await jira.hmg.updateIssueStatus(issueKey, transitionId);
      };

      const getTransitionsFn = async (issueKey: string) => {
        const res = await jira.hmg.getIssueTransitions(issueKey);
        if (res.success && res.data) {
          return (res.data as { transitions: Array<{ id: string; to: { id: string; name: string } }> }).transitions || [];
        }
        return [];
      };

      const result = syncProfileId
        ? await syncStatusWithPathFromDb(
            syncProfileId,
            targetKey,
            fehgStatusId,
            currentStatusId,
            executeTransitionFn,
            this.logger,
            getTransitionsFn
          )
        : await syncStatusWithPath(
            'hmg',
            targetKey,
            fehgStatusId,
            currentStatusId,
            executeTransitionFn,
            this.logger
          );

      if (!result.success && result.stepsExecuted > 0) {
        this.logger.warning(
          `${targetKey}: 상태 동기화 부분 완료 (${result.stepsExecuted}단계 실행 후 실패)`
        );
      }
    } catch (error) {
      const errorMessage =
        describeFetchError(error);
      this.logger.warning(
        `${targetKey}: 상태 동기화 실패 (필드는 업데이트됨) - ${errorMessage}`
      );
    }
  }
}
