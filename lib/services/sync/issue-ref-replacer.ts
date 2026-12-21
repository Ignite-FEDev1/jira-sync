// 설명란(ADF) 안의 소스 티켓 참조를 대상 티켓 참조로 바꾸는 순수 함수 모음
// 예: FEHG → MEMBERSHIP 동기화 시 "FEHG-5066" / FEHG 링크 / 스마트링크 → "MEMBERSHIP-1040" / MEMBERSHIP 링크
//
// 규칙
// - 텍스트 속 키(FEHG-123), 링크 주소(/browse/FEHG-123), 스마트링크(inlineCard 등) 주소를 바꾼다
// - 인라인 코드(code 마크)와 코드 블록(codeBlock)은 건드리지 않는다 (브랜치명 feature/FEHG-123 보호)
// - 텍스트에서 '/' 바로 뒤에 붙은 키는 바꾸지 않는다 (코드 표기 없이 쓴 브랜치명 보호)
// - 대응하는 대상 키가 없으면 원문을 그대로 두고 unresolved 로 돌려준다
// - 입력 ADF는 바꾸지 않고 새 객체를 돌려준다. 이미 바뀐 문서에 다시 돌려도 결과가 같다(멱등)

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface IssueRefContext {
  /** 소스 프로젝트 키 접두사 (예: 'FEHG') */
  sourcePrefix: string;
  /** 소스 Jira 주소 (예: 'https://ignitecorp.atlassian.net') */
  sourceBaseUrl: string;
  /** 대상 Jira 주소 (예: 'https://hmg.atlassian.net') */
  targetBaseUrl: string;
  /** 소스 키 → 대상 키 (없으면 null/undefined) */
  resolve: (sourceKey: string) => string | null | undefined;
}

export interface IssueRefResult {
  adf: any;
  /** 바뀐 소스 키 (중복 제거) */
  replaced: string[];
  /** 대상 키를 못 찾아 그대로 둔 소스 키 (중복 제거) */
  unresolved: string[];
}

const CARD_TYPES = new Set(['inlineCard', 'blockCard', 'embedCard']);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patterns(sourcePrefix: string, sourceBaseUrl: string) {
  const base = escapeRegExp(sourceBaseUrl.replace(/\/+$/, ''));
  const prefix = escapeRegExp(sourcePrefix);
  return {
    // https://ignitecorp.atlassian.net/browse/FEHG-123 (뒤에 ?쿼리 #해시 가능)
    url: new RegExp(`${base}/browse/(${prefix}-\\d+)(?!\\d)`, 'g'),
    // 단독 키: 앞에 영문/숫자/_/-/'/' 가 붙지 않은 FEHG-123
    key: new RegExp(`(?<![A-Za-z0-9_/-])(${prefix}-\\d+)(?!\\d)`, 'g'),
  };
}

/**
 * ADF 안의 소스 키 참조를 모두 모은다 (코드 영역 제외). 조회할 키 목록을 만들 때 쓴다.
 */
export function collectIssueRefs(
  adf: any,
  sourcePrefix: string,
  sourceBaseUrl: string
): string[] {
  const found = new Set<string>();
  const ctx: IssueRefContext = {
    sourcePrefix,
    sourceBaseUrl,
    targetBaseUrl: '',
    resolve: (k) => {
      found.add(k);
      return null;
    },
  };
  replaceIssueRefs(adf, ctx);
  return [...found];
}

/**
 * ADF 안의 소스 키 참조를 대상 키 참조로 바꾼다.
 */
export function replaceIssueRefs(adf: any, ctx: IssueRefContext): IssueRefResult {
  const replaced = new Set<string>();
  const unresolved = new Set<string>();
  const { url: urlRe, key: keyRe } = patterns(ctx.sourcePrefix, ctx.sourceBaseUrl);
  const targetBase = ctx.targetBaseUrl.replace(/\/+$/, '');

  const lookup = (sourceKey: string): string | null => {
    const target = ctx.resolve(sourceKey);
    if (target) {
      replaced.add(sourceKey);
      return target;
    }
    unresolved.add(sourceKey);
    return null;
  };

  const rewriteUrl = (value: string): string =>
    value.replace(urlRe, (whole, sourceKey: string) => {
      const target = lookup(sourceKey);
      return target ? `${targetBase}/browse/${target}` : whole;
    });

  const rewriteText = (value: string): string => {
    // 1) 전체 URL 형태 먼저 (URL 안의 키는 '/' 뒤라서 2단계에서 건드리지 않음)
    const withUrls = rewriteUrl(value);
    // 2) 단독 키
    return withUrls.replace(keyRe, (whole, sourceKey: string) => lookup(sourceKey) ?? whole);
  };

  const walk = (node: any): any => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;

    // 코드 블록은 통째로 그대로
    if (node.type === 'codeBlock') return node;

    const next: any = { ...node };

    if (node.type === 'text' && typeof node.text === 'string') {
      const marks: any[] = Array.isArray(node.marks) ? node.marks : [];
      const isCode = marks.some((m) => m?.type === 'code');
      if (!isCode) {
        next.text = rewriteText(node.text);
      }
      if (marks.length > 0) {
        next.marks = marks.map((m) => {
          if (m?.type === 'link' && typeof m.attrs?.href === 'string') {
            return { ...m, attrs: { ...m.attrs, href: rewriteUrl(m.attrs.href) } };
          }
          return m;
        });
      }
      return next;
    }

    if (CARD_TYPES.has(node.type) && typeof node.attrs?.url === 'string') {
      next.attrs = { ...node.attrs, url: rewriteUrl(node.attrs.url) };
      return next;
    }

    if (Array.isArray(node.content)) {
      next.content = node.content.map(walk);
    }
    return next;
  };

  return {
    adf: walk(adf),
    replaced: [...replaced],
    unresolved: [...unresolved].filter((k) => !replaced.has(k)),
  };
}
