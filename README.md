# jPDF

UPDF에서 영감을 받은 브라우저용 PDF 도구입니다. 읽기, 주석, 페이지 구성, 변환을 지원하며 모든 처리는 로컬에서 합니다.
A lightweight, browser-based PDF reader, annotator, organizer and converter inspired by UPDF. Everything runs locally.

- 분석 문서: [docs/updf-analysis.md](docs/updf-analysis.md)

## 기능

- **읽기**: 연속 스크롤 뷰어, 썸네일·북마크·첨부 파일 탭, 확대/축소/너비 맞춤, 페이지 이동, 텍스트 검색, 소리 내어 읽기
- **주석**: 형광펜, 사각형, 펜, 텍스트, 메모(실제 PDF 주석), 도장, 흰색 지우개, 가리기(실제 삭제), 이미지, 주석 삭제, 실행 취소/다시 실행. 한글 입력도 지원합니다.
- **페이지 구성**: 드래그 정렬, 회전, 삭제, 빈 페이지 삽입
- **도구**: PDF 병합, 분할/추출/범위 삭제, 워터마크, 페이지 번호, 머리글/바닥글·베이츠 번호, 페이지 자르기, PDF 비교, 문서 점검, 숨은 정보 제거, PDF → PNG/JPG/TXT, 이미지 → PDF, 문서 속성, 최적화
- **인쇄**: 툴바 인쇄 버튼 또는 Ctrl+P. 적용 전 주석·편집까지 포함해 원하는 페이지 범위(예: `1-3, 5`)만 인쇄합니다. 데스크톱 앱에서는 "PDF로 저장"도 고를 수 있고, 프린터 오류 시 인쇄용 PDF 저장을 제안합니다.
- 한국어/English UI, 밝은/어두운 테마 × 5색, 파일 드래그 앤 드롭, 단축키(Ctrl+O/S/P/Z/Y/F, Ctrl +/-)

## 실행

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # dist/ (정적 호스팅 가능)
```

## Windows 데스크톱 앱 (Electron)

```bash
npm run desktop     # 빌드 후 Electron 창으로 실행
npm run dist:win    # release/jPDF-<버전>-portable.exe (설치 없이 실행), release/jPDF-Setup-<버전>.exe (설치 프로그램)
npm run test:desktop  # 패키징된 release/win-unpacked/jPDF.exe로 PDF를 열어 렌더링·인쇄 확인
```

- 인터넷 없이 동작합니다. 앱 파일은 `app://` 프로토콜로 로컬에서 읽습니다.
- 설치 프로그램은 `.pdf` 파일 연결을 등록하므로 탐색기에서 "연결 프로그램 → jPDF"로 열 수 있습니다. 포터블 실행 파일에 PDF를 끌어 놓아도 열립니다.
- 코드 서명을 하지 않았기 때문에 처음 실행할 때 Windows SmartScreen 경고가 나올 수 있습니다("추가 정보 → 실행").

## 테스트

```bash
npm test           # 코어 로직 단위 테스트 (Vitest)
npm run typecheck
npm run test:e2e   # 실제 UI E2E (Playwright + 로컬 Chrome, CHROME_PATH로 경로 지정 가능)
```
