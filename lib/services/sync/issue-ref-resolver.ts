// 설명란 소스 키 → 대상 키 조회 + 변환 (동기화 1회 실행 단위)
// FEHG-5193: FEHG → MEMBERSHIP 싱크 시 설명란의 FEHG 번호/링크를 MEMBERSHIP 번호/링크로 대체
//
// 흐름
// 1) seed(): 이번 실행의 소스 티켓들 link field(customfield_10306)로 캐시를 채운다
// 2) rewrite(): 설명란에서 키를 모으고, 캐시에 없는 키만 JQL 한 번으로 조회한 뒤 변환한다
// 3) remember(): 새로 만든 티켓 키를 캐시에 넣는다
// 4) runPostPass(): 자기 참조·같은 실행에서 새로 생긴 티켓 참조 때문에 못 바꾼 설명란만 다시 업데이트한다

/* eslint-disable @typescript-eslint/no-explicit-any */

import { JiraIssue } from '@/lib/types/jira';
import { jira } from '@/lib/services/jira';
import { JIRA_ENDPOINTS } from '@/lib/constants/jira';
import { SyncLogger } from './logger';
import { collectIssueRefs, replaceIssueRefs } from './issue-ref-replacer';

/** 설명란 번호 대체를 적용할 대상 프로젝트 */
export const ISSUE_REF_REPLACE_TARGETS = new Set(['MEMBERSHIP']);

const LOOKUP_CHUNK = 50;

interface PendingRewrite {
  targetKey: string;
  /** 변환 전 설명란 (미디어 제거 후 값) */
  description: unknown;
  unresolvedCount: number;
}

export class IssueRefResolver {
  private cache = new Map<string, string | null>();
  private pending = new Map<string, PendingRewrite>();
  private replacedTotal = 0;
  private unresolvedKeys = new Set<string>();
  private readonly keyPattern: RegExp;

  constructor(
    private readonly opts: {
      sourcePrefix: string;
      targetProjectKey: string;
      linkFieldId: string;
      logger: SyncLogger;
    }
  ) {
    this.keyPattern = new RegExp(`(${opts.targetProjectKey}-\\d+)`);
  }

  /** link field 값(URL 문자열 등)에서 대상 키 추출 */
  private extractTargetKey(raw: unknown): string | null {
    const value =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? String(raw[0] ?? '')
          : raw && typeof raw === 'object' && 'value' in raw
            ? String((raw as { value?: unknown }).value ?? '')
            : '';
    return value.match(this.keyPattern)?.[1] ?? null;
  }

  /** 이번 실행의 소스 티켓으로 캐시 채우기 (추가 조회 없이) */
  seed(tickets: JiraIssue[]): void {
    for (const t of tickets) {
      const targetKey = this.extractTargetKey(t.fields[this.opts.linkFieldId]);
      if (targetKey) this.cache.set(t.key, targetKey);
    }
  }

  /** 새로 만들었거나 이미 아는 짝을 캐시에 기록 */
  remember(sourceKey: string, targetKey: string): void {
    this.cache.set(sourceKey, targetKey);
  }

  /** 캐시에 없는 키를 소스 Jira에서 조회 (link field만) */
  private async lookupMissing(keys: string[]): Promise<void> {
    const missing = keys.filter((k) => !this.cache.has(k));
    for (let i = 0; i < missing.length; i += LOOKUP_CHUNK) {
      const chunk = missing.slice(i, i + LOOKUP_CHUNK);
      // 조회 실패·삭제된 키는 null 로 남겨 다시 조회하지 않음 (재시도는 runPostPass 에서)
      chunk.forEach((k) => this.cache.set(k, null));
      try {
        const res = await jira.ignite.searchIssues(
          `key in (${chunk.join(',')})`,
          chunk.length,
          [this.opts.linkFieldId]
        );
        const issues = (res.success && res.data?.issues) || [];
        for (const issue of issues) {
          const targetKey = this.extractTargetKey(issue.fields[this.opts.linkFieldId]);
          if (targetKey) this.cache.set(issue.key, targetKey);
        }
      } catch (e) {
        this.opts.logger.warning(
          `설명란 번호 조회 실패 (${chunk.length}건) - 원문 유지: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }
  }

  private convert(description: unknown) {
    return replaceIssueRefs(description, {
      sourcePrefix: this.opts.sourcePrefix,
      sourceBaseUrl: JIRA_ENDPOINTS.IGNITE,
      targetBaseUrl: JIRA_ENDPOINTS.HMG,
      resolve: (k) => this.cache.get(k) ?? null,
    });
  }

  /**
   * 설명란 변환. targetKey 를 알면(업데이트) 자기 참조도 바로 바꾼다.
   * 생성 경로에서는 targetKey 없이 부르고, 생성 후 markPendingIfNeeded() 를 부른다.
   */
  async rewrite(
    sourceKey: string,
    targetKey: string | null,
    description: unknown
  ): Promise<{ description: unknown; unresolved: string[] }> {
    if (!description || typeof description !== 'object') {
      return { description, unresolved: [] };
    }
    if (targetKey) this.remember(sourceKey, targetKey);

    const refs = collectIssueRefs(description, this.opts.sourcePrefix, JIRA_ENDPOINTS.IGNITE);
    if (refs.length === 0) return { description, unresolved: [] };

    await this.lookupMissing(refs);
    const result = this.convert(description);
    this.replacedTotal += result.replaced.length;
    if (result.replaced.length > 0 || result.unresolved.length > 0) {
      this.opts.logger.info(
        `${sourceKey}: 설명란 번호 대체 ${result.replaced.length}건` +
          (result.unresolved.length > 0 ? ` / 원문 유지 ${result.unresolved.join(', ')}` : '')
      );
    }
    return { description: result.adf, unresolved: result.unresolved };
  }

  /** 못 바꾼 참조가 있으면 실행 끝 후처리 대상으로 기록 */
  markPendingIfNeeded(
    sourceKey: string,
    targetKey: string,
    originalDescription: unknown,
    unresolved: string[]
  ): void {
    if (unresolved.length === 0) return;
    this.pending.set(sourceKey, {
      targetKey,
      description: originalDescription,
      unresolvedCount: unresolved.length,
    });
  }

  /**
   * 실행 끝 후처리: 그사이 짝이 생긴 참조가 있으면 설명란만 다시 업데이트
   */
  async runPostPass(): Promise<void> {
    for (const [sourceKey, item] of this.pending) {
      const result = this.convert(item.description);
      result.unresolved.forEach((k) => this.unresolvedKeys.add(k));
      if (result.unresolved.length >= item.unresolvedCount) continue; // 더 바뀐 게 없음

      const update = await jira.hmg.updateIssue(item.targetKey, {
        fields: { description: result.adf } as any,
      });
      if (update.success) {
        this.opts.logger.success(
          `${item.targetKey}: 설명란 번호 후처리 완료 (${sourceKey}, 남은 원문 ${result.unresolved.length}건)`
        );
      } else {
        this.opts.logger.warning(`${item.targetKey}: 설명란 번호 후처리 실패 - 다음 싱크에서 다시 시도`);
      }
    }
    if (this.replacedTotal > 0 || this.unresolvedKeys.size > 0) {
      this.opts.logger.info(
        `설명란 번호 대체: 총 ${this.replacedTotal}건` +
          (this.unresolvedKeys.size > 0
            ? ` / 짝이 없어 원문 유지 ${this.unresolvedKeys.size}건 (${[...this.unresolvedKeys].join(', ')})`
            : '')
      );
    }
    this.pending.clear();
  }
}
