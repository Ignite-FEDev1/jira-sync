/**
 * 설명란 FEHG → MEMBERSHIP 참조 대체 테스트 (FEHG-5193)
 *
 * 실행: node --test lib/services/sync/issue-ref-replacer.test.mts
 *   (Node 22.18+ 는 TS 타입 제거가 기본. 또는 npx tsx --test ...)
 *
 * 픽스처는 실제 FEHG 티켓 설명란 모양을 본떴다
 * (링크 텍스트+제목, 스마트링크, 인라인 코드 브랜치명, 맨 텍스트 키, 이미 MEMBERSHIP 링크인 경우).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

const { replaceIssueRefs, collectIssueRefs } = await import('./issue-ref-replacer.ts');

const IGNITE = 'https://ignitecorp.atlassian.net';
const HMG = 'https://hmg.atlassian.net';

// 매핑 예시 (FEHG-5066 외에는 실제 customfield_10306 값)
const MAP: Record<string, string> = {
  'FEHG-5066': 'MEMBERSHIP-1043',
  'FEHG-5064': 'MEMBERSHIP-1042',
  'FEHG-5065': 'MEMBERSHIP-1040',
  'FEHG-4863': 'MEMBERSHIP-303',
  'FEHG-5213': 'MEMBERSHIP-1311',
  'FEHG-5214': 'MEMBERSHIP-1312',
  'FEHG-5110': 'MEMBERSHIP-1275',
};

const ctx = (map: Record<string, string> = MAP) => ({
  sourcePrefix: 'FEHG',
  sourceBaseUrl: IGNITE,
  targetBaseUrl: HMG,
  resolve: (k: string) => map[k],
});

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const text = (t: string, marks?: unknown[]) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const link = (href: string) => ({ type: 'link', attrs: { href } });
const code = { type: 'code' };

test('링크: 키 텍스트와 주소를 함께 바꾼다 (FEHG-5299 모양)', () => {
  const input = doc(p(
    text('회원 관리 목록·상세 조회 API 연동('),
    text('FEHG-5066', [link(`${IGNITE}/browse/FEHG-5066`)]),
    text(')')
  ));
  const { adf, replaced, unresolved } = replaceIssueRefs(input, ctx());
  const node = adf.content[0].content[1];
  assert.equal(node.text, 'MEMBERSHIP-1043');
  assert.equal(node.marks[0].attrs.href, `${HMG}/browse/MEMBERSHIP-1043`);
  assert.deepEqual(replaced, ['FEHG-5066']);
  assert.deepEqual(unresolved, []);
});

test('링크 텍스트에 제목이 붙어 있어도 키만 바꾼다 (FEHG-5251 모양)', () => {
  const input = doc(p(text('FEHG-5064 회원 관리 - 목록 - 마크업', [link(`${IGNITE}/browse/FEHG-5064`)])));
  const { adf } = replaceIssueRefs(input, ctx());
  const node = adf.content[0].content[0];
  assert.equal(node.text, 'MEMBERSHIP-1042 회원 관리 - 목록 - 마크업');
  assert.equal(node.marks[0].attrs.href, `${HMG}/browse/MEMBERSHIP-1042`);
});

test('스마트링크(inlineCard) 주소를 바꾼다 (FEHG-5185 모양)', () => {
  const input = doc(p(text('설계 티켓: '), { type: 'inlineCard', attrs: { url: `${IGNITE}/browse/FEHG-4863` } }));
  const { adf } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[1].attrs.url, `${HMG}/browse/MEMBERSHIP-303`);
});

test('맨 텍스트 키를 바꾼다 (FEHG-5219 모양)', () => {
  const input = doc(p(text('- 관련 이슈: FEHG-5213 (목록 응답 정규화 유틸 도입)')));
  const { adf } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[0].text, '- 관련 이슈: MEMBERSHIP-1311 (목록 응답 정규화 유틸 도입)');
});

test('한 텍스트 안의 여러 키를 모두 바꾼다', () => {
  const input = doc(p(text('FEHG-5064, FEHG-5065 선행')));
  const { adf, replaced } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[0].text, 'MEMBERSHIP-1042, MEMBERSHIP-1040 선행');
  assert.deepEqual(replaced.sort(), ['FEHG-5064', 'FEHG-5065']);
});

test('인라인 코드의 브랜치명은 그대로 둔다 (FEHG-5214 모양)', () => {
  const input = doc(p(text('브랜치 '), text('feature/FEHG-5214', [code])));
  const { adf, replaced } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[1].text, 'feature/FEHG-5214');
  assert.deepEqual(replaced, []);
});

test('코드 표기 없이 쓴 브랜치명(/ 뒤 키)도 그대로 둔다', () => {
  const input = doc(p(text('feature/FEHG-4772(API 요청 구조) 머지 후 도입')));
  const { adf } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[0].text, 'feature/FEHG-4772(API 요청 구조) 머지 후 도입');
});

test('코드 블록은 통째로 그대로 둔다', () => {
  const block = { type: 'codeBlock', attrs: { language: 'bash' }, content: [text('git checkout feature/FEHG-5110 # FEHG-5110')] };
  const { adf } = replaceIssueRefs(doc(block), ctx());
  assert.deepEqual(adf.content[0], block);
});

test('텍스트로 적힌 FEHG 주소도 MEMBERSHIP 주소로 바꾼다', () => {
  const url = `${IGNITE}/browse/FEHG-5110`;
  const input = doc(p(text(url, [link(url)])));
  const { adf } = replaceIssueRefs(input, ctx());
  const node = adf.content[0].content[0];
  assert.equal(node.text, `${HMG}/browse/MEMBERSHIP-1275`);
  assert.equal(node.marks[0].attrs.href, `${HMG}/browse/MEMBERSHIP-1275`);
});

test('주소 뒤 쿼리는 유지한다', () => {
  const input = doc(p(text('댓글', [link(`${IGNITE}/browse/FEHG-5110?focusedCommentId=1`)])));
  const { adf } = replaceIssueRefs(input, ctx());
  assert.equal(adf.content[0].content[0].marks[0].attrs.href, `${HMG}/browse/MEMBERSHIP-1275?focusedCommentId=1`);
});

test('매핑이 없는 키는 그대로 두고 unresolved 로 알려 준다', () => {
  const input = doc(p(text('FEHG-9999', [link(`${IGNITE}/browse/FEHG-9999`)])));
  const { adf, replaced, unresolved } = replaceIssueRefs(input, ctx());
  assert.deepEqual(adf, input);
  assert.deepEqual(replaced, []);
  assert.deepEqual(unresolved, ['FEHG-9999']);
});

test('이미 MEMBERSHIP 링크와 다른 주소(슬랙, 피그마)는 건드리지 않는다', () => {
  const input = doc(p(
    text('MEMBERSHIP-826', [link(`${HMG}/browse/MEMBERSHIP-826`)]),
    { type: 'inlineCard', attrs: { url: 'https://www.figma.com/design/abc?node-id=1-2' } },
    text('스레드', [link('https://ignite0830.slack.com/archives/C0617SQTU67/p1796805191350019')])
  ));
  const { adf, replaced, unresolved } = replaceIssueRefs(input, ctx());
  assert.deepEqual(adf, input);
  assert.deepEqual([...replaced, ...unresolved], []);
});

test('비슷한 키(FEHG-50660, XFEHG-5066)는 건드리지 않는다', () => {
  const input = doc(p(text('FEHG-50660 XFEHG-5066 FEHG-5066a')));
  const { adf } = replaceIssueRefs(input, ctx({ ...MAP, 'FEHG-50660': 'MEMBERSHIP-1' }));
  // FEHG-50660 은 정확한 키라 바뀐다. XFEHG-5066 은 앞 글자가 붙어 그대로. FEHG-5066a 는 숫자 경계라 바뀐다.
  assert.equal(adf.content[0].content[0].text, 'MEMBERSHIP-1 XFEHG-5066 MEMBERSHIP-1043a');
});

test('입력을 바꾸지 않고, 두 번 돌려도 결과가 같다', () => {
  const input = doc(p(text('FEHG-5213', [link(`${IGNITE}/browse/FEHG-5213`)])));
  const snapshot = JSON.parse(JSON.stringify(input));
  const once = replaceIssueRefs(input, ctx()).adf;
  const twice = replaceIssueRefs(once, ctx()).adf;
  assert.deepEqual(input, snapshot);
  assert.deepEqual(twice, once);
});

test('자기 참조: 생성 전에는 unresolved, 생성 후 키를 알면 바뀐다', () => {
  const input = doc(p(text('브랜치 기준 FEHG-5300')));
  const before = replaceIssueRefs(input, ctx());
  assert.deepEqual(before.unresolved, ['FEHG-5300']);
  const after = replaceIssueRefs(input, ctx({ ...MAP, 'FEHG-5300': 'MEMBERSHIP-1500' }));
  assert.equal(after.adf.content[0].content[0].text, '브랜치 기준 MEMBERSHIP-1500');
});

test('collectIssueRefs: 조회할 키만 모은다 (코드 영역 제외)', () => {
  const input = doc(
    p(text('FEHG-5064', [link(`${IGNITE}/browse/FEHG-5064`)]), text(' '), text('feature/FEHG-5214', [code])),
    p({ type: 'inlineCard', attrs: { url: `${IGNITE}/browse/FEHG-4863` } }),
    { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('관련: FEHG-5213'))] }] }
  );
  assert.deepEqual(collectIssueRefs(input, 'FEHG', IGNITE).sort(), ['FEHG-4863', 'FEHG-5064', 'FEHG-5213']);
});
