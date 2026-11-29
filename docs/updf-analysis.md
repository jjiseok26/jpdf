# UPDF 분석 (REA) 및 jPDF 설계

## 1. 범위와 방법

- **REA**: [REA (Reverse Engineer Anything, npm `rea-agents`)](https://github.com/morluto/rea)는 바이너리·패키지를 실행하지 않고 정적으로 분석해서 Evidence(증거 기록)를 돌려주는 MCP 서버/CLI입니다.
- **1차 분석 (PR #2)**: REA와 UPDF가 없는 환경이라 공개 정보로 기능을 분해했습니다(2~5장).
- **2차 분석 (R장)**: 사용자 Windows PC에 설치된 **UPDF 3.0.1.0** (`C:\Program Files (x86)\UPDF`)을 **REA 6.10.1 CLI**로 분석했습니다.
  - Cursor에 등록된 REA MCP 서버는 연결 오류 상태였고, `npx` 캐시의 `rea-agents@6.7.0`은 의존성 파일이 빠져서 실행되지 않았습니다. 그래서 임시 폴더에 `rea-agents@6.10.1`을 새로 설치해서 CLI로 실행했습니다(설정 파일은 바꾸지 않음).
  - `rea doctor` 결과 네이티브 디컴파일 엔진(Ghidra, Hopper, IDA, Kuna)이 없습니다. 그래서 **엔진 없이 동작하는 REA 도구**만 썼습니다: `inspect-pe-imports`(임포트 테이블), `inspect-pe-resources`, `inspect-pe-certificates`, `inspect-managed-artifact`.
- **원칙**: 디컴파일이나 코드 복사는 하지 않았습니다. DLL 간 임포트 심볼 이름(어떤 모듈이 어떤 기능을 쓰는지)과 설치 폴더 구성만 관찰해서 **구조와 기능 목록**을 얻고, jPDF는 오픈소스(pdf.js, pdf-lib)로 새로 구현했습니다.
- **표기**: *관찰* = REA Evidence나 파일 목록에서 직접 확인한 사실, *추론* = 관찰에서 이끌어낸 해석, *미확인* = 정적 분석으로 알 수 없는 부분입니다.

## R. REA 분석 결과 (UPDF 3.0.1.0, Windows x64)

### R.1 식별 정보 (관찰)

| 항목 | 값 | 근거 |
| --- | --- | --- |
| 실행 파일 | `UPDF.exe` PE32+ x86-64, 19,130,416 bytes, SHA-256 `05af2268…a26fd` | `inspect_pe_imports` Evidence `ev_d915b483…` |
| 제조사 | Superace Software Technology Co., Ltd. (버전 리소스) | `inspect_pe_resources` Evidence `ev_830dccbf…` |
| 코드 서명 | Authenticode PKCS#7 서명(SHA-256 다이제스트) 1개 | `inspect_pe_certificates` (서명 검증은 하지 않음) |
| 관리 코드 여부 | `updfofficeaddin.dll`도 CLI 디렉터리가 없는 네이티브 DLL (.NET 아님) | `inspect_managed_artifact` Evidence `ev_b55dd4af…` |

### R.2 아키텍처 (관찰 + 추론)

`UPDF.exe`의 임포트 테이블(DLL별 함수 수)에서 계층 구조가 그대로 드러납니다.

```text
UPDF.exe (C++ / Qt 6 Widgets UI)
 ├─ Qt6Widgets 1861, Qt6Core 1676, Qt6Gui 975 ......... 데스크톱 UI (QWidget 기반, QML은 일부: Qt6Quick 4)
 ├─ Qt6WebEngine* 145, Qt6WebChannel 6 ................ 내장 Chromium 웹뷰 (로그인, 결제, AI 채팅 화면 추론)
 ├─ Qt6Multimedia 57, Qt6TextToSpeech 17, Qt6Svg ...... 소리 내어 읽기(QTextToSpeech::say), 아이콘/미디어
 ├─ Qt6PrintSupport 21, WINSPOOL ...................... 인쇄
 ├─ UPDFKit.dll 741 ................................... 자체 PDF 엔진 (C API)
 ├─ network.dll 464 ................................... 계정, 클라우드, AI, 분석(GA), 사용량 제한
 ├─ utils.dll 139 ..................................... 설정, HTTP 요청, 다운로드/업데이트, 언어 카탈로그, 라이선스
 ├─ signaturetool.dll 17 .............................. 인증서·디지털 서명
 └─ (동적 로드) SolidFramework\Win64\* ................ Office 변환·OCR 엔진
```

- **PDF 엔진 `UPDFKit.dll` (추론: PDFium 기반)**: 내보내는 함수 이름이 `PDF_LoadDocument`, `PDF_RenderPageBitmap`, `FORM_OnLButtonDown`, `PDFDOC_InitFormFillEnvironment`처럼 PDFium의 `FPDF_*`/`FORM_*` 규칙과 같고, `PDFV8_Init`(V8 자바스크립트)이 있으며, `THIRD_PARTY_NOTICES.txt`에 PDFium·V8이 나옵니다. 자체 임포트는 Win32/CRT뿐이라 단일 정적 링크 엔진입니다.
- **변환/OCR (관찰)**: `SolidFramework\Win64`에 `DOCXFlt.flt`, `XlsxFlt.flt`, `PptxFlt.flt`, `htmFlt.flt`, `RtfFlt.flt`, `CsvFlt.flt`, `JsonFlt.flt`, `txtFlt.flt`, `PdfFlt.flt`와 `ocr_solid.dll`, `tesseract.dll`이 있습니다. 즉 Office 변환은 상용 **Solid Framework SDK**, OCR은 Solid OCR + **Tesseract**입니다.
- **기타 라이브러리 (관찰)**: OpenSSL 3, libcurl, zlib, 7-Zip, cld2(언어 감지), rlottie(애니메이션), Crashpad(크래시 리포트), gafirebase(Google Analytics/Firebase).
- **테마 (관찰)**: `runtime-rcc`에 Qt 리소스 팩 15개가 있습니다(`updf-theme-light*`, `updf-theme-dark*` × blue/green/orange/purple/red/burgundy). 밝은/어두운 모드 × 강조색 구조입니다.
- **셸 통합 (관찰)**: `updfthumbnail.dll`(탐색기 미리보기), `updfexplpv.dll`, `updfextension*.dll`/`.msix`(탐색기 메뉴), `updfofficeaddin.dll`(Office 추가 기능).

### R.3 PDF 엔진 기능 지도 (UPDF.exe가 쓰는 UPDFKit API, 관찰)

| API 그룹 (함수 수) | 대표 함수 | 의미하는 기능 |
| --- | --- | --- |
| `PDFAnnot` (104) | `AddInkStroke`, `SetCalloutPoints`, `GetMeasureValue`, `SetAttachmentPoints` | 실제 PDF 주석 객체 편집, 측정 도구, 설명선 |
| `PDFPageField`/`PDFPageFields` (113) | `SetCalculateAction`, `SetFormatAction`, `NewAndAddField` | 양식 필드 만들기·계산·서식 |
| `PDFJS`/`PDFJSInterpreter` (31) | `CreateNumberFormatScript`, `CreateDateKeystrokeScript` | Acrobat 호환 양식 스크립트 생성 |
| `PDFText`/`PDFTextSearcher`/`PDFInsertionPoint` (73) | `InsertEx`, `RemovePrevChar`, `ReplaceText`, `MoveWordForward` | 기존 텍스트 직접 편집(커서 단위), 찾아 바꾸기 |
| `PDFImage`/`PDFPath`/`PDFShading`/`PDFPageObj` (31) | `CropRect`, `Rotate`, `FlipH`, `ReplaceBitmap` | 이미지·도형 객체 편집 |
| `PDFTagged`/`PDFTaggedElement` (60) | `SetHeaderFooterFormat`, `SetPageRange`, `SetTiling`, `CreateTrialWatermark` | 머리글/바닥글, 워터마크, 배경(페이지 범위, 바둑판) |
| `PDFPage` (37) | `SetCropBox`, `Flatten`, `AddImage` | 자르기, 평탄화 |
| `PDFDoc` (17) | `CountWords`, `FindImageOnlyPages`, `FindDifferentSizePages`, `FindAnnotatedPages`, `FindTextRotatedPages`, `AddAttachment` | 문서 점검(일괄 처리 조건), 첨부 파일 |
| `PDFBookmark` (10), `PDFAttachment` (13), `PDFLink`/`PDFDest`/`PDFAction` (25) | `AddChild`, `InsertAfter`, `SetDest` | 북마크 편집, 첨부, 링크 |
| `PDFComparator` (7) | `SetLeftDocument`, `Execute`, `GetResultWithJson`, `ExportResultToPDF` | 두 PDF 비교 |
| `PDFRedact` (4) | `Apply`, `ApplyRedactions`, `SanitizeDocument`, `RemoveHiddenInfo` | 가리기(실제 삭제), 숨은 정보 제거 |
| `PDFMerge` (8), `PDFOptimizer` (3), `PDFExport` (11) | `SetKeepBookmark`, `CreateByConfig`, `ExportPDFX`, `ExportScanPDF` | 병합, 압축, PDF/A·PDF/X, 스캔 PDF |
| `PDFSignature` (6) + `signaturetool` | `Sign`, `isAllSigatureValid`, `ImportCertificate` | 디지털 서명·인증서 |
| `PDFInvoice`/`PDFExpense` (10) | `IsInvoice`, `GetCategory` | 청구서·영수증 인식 (AI) |
| `PDFTranslator` (4) | `SetTranslation` | PDF 번역 |
| `PDFUndoCommand` (3), `PDFSerialize` (8) | `Undo`, `FromAnnots` | 실행 취소, 복사·붙여넣기 직렬화 |
| `PDFTrialWatermark` (3) | `Add`, `Remove` | 무료판 워터마크 |

### R.4 UI·서비스 구조 (관찰)

- **화면 구성**: `network.dll`의 분석 이벤트 이름(`GaManager::take*`)이 UI 화면을 그대로 보여 줍니다. 홈(`takeHomeTools`), 읽기 툴바(`takeReadToolbarClick`), 보기 설정, **왼쪽 내비게이션 탭**(`takeNavigationBookmark`, `takeNavigationAttachment`, `takeNavigationComment`, `takeNavigationFind`, `takeNavigationThumbnailMenu`), 페이지 구성(`takeOrganizeClick`, `takeExtractApply`, `takeInsertApply`, `takeReplaceApply`, `takeSplitApply`, `takeCropApply`, `takeSplitPageClick`), 주석·편집(`takeCommentApply`, `takeEditTextApply`, `takeEditImageApply`), 양식(`takeFormApply`), 가리기(`takeRedactApply`), 비교(`takeComparePageClick`), 일괄 처리(`takeBatchMergeApply`, `takeBatchConvertApply`, `takeBatchOCRApply`, `takeBatchEncryptApply`, `takeBatchCompressApply`, `takeBatchPrintApply`), AI(`takeCopilotClick`, `takeAIGenerateBookmark`, `takeAIStampApply`, `takeAIGenerateImageClick`), 공유(`takeUPDFShare`).
- **AI (`ChatGPTManager`, 51)**: `ReqAskExplain`, `sigAskSummarizeRsp`, `sigAskTranslateRsp`, `sigChatPdfGPTRsp`, `ReqChatHistory`. 클라우드 LLM 서버(`AIServerHost`)로 요청합니다.
- **클라우드 (`CloudManager` 111, `OssWrapper`, `TransportController`)**: 업로드/다운로드, 버전, 공유 링크, 서명 목록 동기화. 객체 스토리지(OSS) 업로드.
- **계정·과금 (`UserCenterManager`, `Loginutil`, `LimitUseMgr`, `EnterpriseLimitUse`)**: 기기 바인딩, 요금제, OCR·변환 남은 횟수, 일괄 처리·비교·워터마크 제한, 기업판 정책.
- **미확인**: 함수 내부 로직, 네트워크 프로토콜 상세, 실행 중 동작. 디컴파일 엔진이 없고 앱을 실행하지 않았습니다.

### R.5 분석 결과를 jPDF 설계에 반영한 방법

| REA에서 찾은 UPDF 모듈 | jPDF 구현 (이번 변경) | 방식 |
| --- | --- | --- |
| 내비게이션 탭: 썸네일/북마크/첨부 | 사이드바 탭 3개 | pdf.js `getOutline`/`getAttachments`로 읽기 |
| `PDFBookmark_AddChild/SetDest` | 북마크 추가·삭제, 중첩 구조 저장 | `setBookmarks`: `/Outlines` 트리를 직접 작성 |
| `PDFDoc_AddAttachment` | 파일 첨부·다운로드 | `addAttachments` (pdf-lib `attach`) |
| `PDFPage_SetCropBox`, `takeCropApply` | 페이지 자르기(여백, 페이지 범위) | `cropPages` |
| `PDFTaggedElement_SetHeaderFooterFormat/SetPageRange` | 머리글/바닥글 + 베이츠 번호 + 날짜 토큰 | `addHeaderFooter` |
| `PDFRedact_Apply` | 가리기 도구 (실제 삭제) | 검은 상자를 그린 뒤 해당 페이지를 이미지로 바꿔 텍스트를 없앰 (`replacePagesWithImages`) |
| `PDFRedact_SanitizeDocument/RemoveHiddenInfo` | 숨은 정보 제거 | `sanitize`: 메타데이터, 첨부, JavaScript/OpenAction, 주석 |
| `PDFDoc_CountWords/Find*Pages` | 문서 점검 | `inspectDocument`: 단어·글자 수, 텍스트 없는 페이지(OCR 대상), 크기 다른 페이지, 주석·회전 페이지 |
| `PDFComparator_*` | PDF 비교 | `compareTexts`: 페이지별 줄 단위 LCS diff, 보고서 다운로드 |
| `QTextToSpeech::say` | 소리 내어 읽기 | Web Speech API, 한글이면 `ko-KR` |
| `updf-theme-{light,dark}{color}.rcc` | 밝은/어두운 × 5색 테마 | CSS 변수 (`data-theme`, `data-accent`) |

## 2. 제품 개요

| 항목 | 내용 |
| --- | --- |
| 제품 | UPDF (Superace Software Technology) |
| 분류 | AI 기능을 포함한 올인원 PDF 편집기 (Adobe Acrobat 대체 포지션) |
| 플랫폼 | Windows, macOS, iOS, Android (하나의 계정/라이선스로 여러 기기에서 사용) |
| 과금 | 무료 체험(워터마크 등 제한) + 연간/영구 라이선스, AI 기능은 별도 애드온 |
| 차별점 | 가벼운 네이티브 앱, 깔끔한 UI, AI 요약/번역/채팅, 클라우드 동기화 |

## 3. 기능 분해 (Feature map)

| 영역 | UPDF 기능 | 핵심 기술 요소 |
| --- | --- | --- |
| 읽기 | 페이지 렌더링, 썸네일, 확대/축소, 단일·연속·양면 보기, 텍스트 검색, 북마크, 슬라이드쇼 | PDF 파싱/래스터화, 텍스트 추출 |
| 주석 | 형광펜, 밑줄, 취소선, 메모(스티키 노트), 텍스트 상자, 도형, 연필, 도장, 스티커, 서명 | PDF Annotation 객체(/Highlight, /Text, /Ink, /Stamp …) |
| 편집 | 기존 텍스트/이미지/링크 직접 편집, 워터마크, 배경, 머리글·바닥글, 베이츠 번호 | 콘텐츠 스트림 수정, 폰트 서브셋 재임베딩 |
| 페이지 구성 | 삽입, 교체, 추출, 분할, 회전, 삭제, 순서 변경, 크롭 | 페이지 트리 조작 |
| 변환 | PDF → Word/Excel/PPT/이미지/텍스트/HTML/XML/CSV/RTF/PDF-A, 이미지 → PDF | 레이아웃 분석, 래스터화, OCR |
| OCR | 스캔본을 검색·편집 가능한 PDF로 (다국어) | OCR 엔진 + 보이지 않는 텍스트 레이어 |
| AI | 요약, 번역, 설명, PDF와 채팅, 마인드맵 | 텍스트 추출 + 클라우드 LLM API |
| 보안 | 열기/권한 암호, 민감 정보 가리기(Redaction) | PDF 암호화(RC4/AES), 콘텐츠 실제 삭제 |
| 양식/서명 | 양식 채우기, 양식 만들기, 전자 서명 | AcroForm 필드, 서명 외형 스트림 |
| 일괄 처리 | 일괄 변환, 병합, 삽입, 인쇄, 암호화 | 위 기능의 배치 실행 |
| 기타 | 압축, 비교, 클라우드 저장소, 인쇄 | 이미지 재압축, 객체 정리 |

## 4. 구조 추정

```text
UI 셸 (네이티브: Windows/macOS/모바일)
 ├─ 모드 레일: 읽기 / 주석 / 편집 / 페이지 구성 / 도구 / AI
 ├─ 문서 모델: PDF 파서 + 렌더러 (자체 또는 상용 SDK, 미확인)
 ├─ 편집 계층: 주석 객체, 콘텐츠 스트림 편집, 페이지 트리 조작
 ├─ 변환 계층: 레이아웃 분석 → Office 포맷 출력, OCR 엔진
 └─ 서비스: 계정/라이선스, 클라우드 동기화, AI(LLM API)
```

UX 관찰 결과(이 패턴을 jPDF에 그대로 반영):

1. 왼쪽 세로 **모드 레일**로 작업 모드를 전환합니다.
2. 모드마다 **상단 서브 툴바**가 바뀝니다(예: 주석 모드는 도구, 색, 크기).
3. 왼쪽 **썸네일 패널**과 가운데 **연속 스크롤 뷰어**를 사용합니다.
4. 페이지 구성 모드는 **카드 그리드**에서 드래그로 정렬하고 페이지별 회전·삭제·삽입 버튼을 제공합니다.
5. 도구는 **사이드 패널의 접이식 섹션**으로 노출합니다.

## 5. jPDF: 비슷한 프로그램 구현

브라우저에서 동작하는 PDF 도구입니다. 모든 처리는 로컬에서 하며 서버 업로드가 없습니다.

| 기술 | 역할 |
| --- | --- |
| Vite + TypeScript | 빌드, 프레임워크 없는 UI |
| pdf.js (`pdfjs-dist`) | 렌더링, 썸네일, 텍스트 추출/검색, 이미지 변환 |
| pdf-lib | 병합, 분할, 페이지 구성, 주석 적용, 워터마크, 페이지 번호, 메타데이터, 이미지 → PDF |
| Vitest / Playwright | 코어 단위 테스트 / 실제 UI E2E 테스트 |

### UPDF 기능 대비 구현 현황

| UPDF 기능 | jPDF | 구현 방식 / 한계 |
| --- | --- | --- |
| 읽기, 썸네일, 확대/축소, 페이지 이동 | 구현 | pdf.js 연속 스크롤 뷰어, 지연 렌더링(IntersectionObserver) |
| 텍스트 검색 | 구현 | 페이지별 텍스트 추출 후 검색, 결과 클릭 시 해당 페이지로 이동 |
| 형광펜 / 사각형 / 펜 / 텍스트 / 도장 / 흰색 지우개 / 이미지 | 구현 | SVG 오버레이에서 편집하고, 적용 시 PDF 콘텐츠에 굽기(flatten) |
| 메모(스티키 노트) | 구현 | 실제 PDF `/Text` 주석으로 저장해서 다른 뷰어에서도 보임 |
| 한글 텍스트/도장/워터마크 | 구현 | 표준 14폰트는 한글을 인코딩하지 못해서 캔버스로 PNG를 만들어 삽입 |
| 실행 취소 / 다시 실행 | 구현 | 문서 바이트와 대기 중 주석의 스냅샷 히스토리(최대 50단계) |
| 페이지 회전, 삭제, 빈 페이지 삽입, 드래그 정렬 | 구현 | `organize(plan)` 한 번에 적용 |
| 병합, 분할(N페이지), 범위 추출/삭제 | 구현 | pdf-lib `copyPages` |
| 워터마크, 페이지 번호 | 구현 | 페이지 번호는 회전되지 않은 페이지 좌표 기준 |
| PDF → PNG/JPG/TXT, 이미지 → PDF | 구현 | pdf.js 래스터화(2배), 텍스트 추출, pdf-lib 이미지 임베드(A4 맞춤) |
| 문서 속성(메타데이터), 최적화 | 구현 | 최적화는 객체 스트림으로 다시 저장(이미지 재압축은 하지 않음) |
| 한/영 UI | 구현 | 브라우저 언어로 자동 선택, 토글 가능 |
| 북마크, 첨부 파일 (내비게이션 탭) | 구현 | `/Outlines` 직접 작성, pdf-lib `attach`. 페이지 구성·병합·최적화는 새 문서를 만들기 때문에 북마크와 첨부가 빠집니다 |
| 자르기, 머리글/바닥글, 베이츠 번호 | 구현 | CropBox 설정, 페이지 범위·토큰 지원 |
| 가리기(Redaction), 숨은 정보 제거 | 구현 | 가린 페이지는 이미지로 바뀌어서(144dpi) 그 페이지의 텍스트 선택·검색은 할 수 없습니다 |
| PDF 비교, 문서 점검 | 구현 | 텍스트 기준 비교(레이아웃·이미지 차이는 감지하지 않음) |
| 소리 내어 읽기, 테마 | 구현 | Web Speech API, CSS 변수 |
| 기존 텍스트 직접 편집 | 부분 구현 | 흰색 지우개와 텍스트로 대체(콘텐츠 스트림 편집은 하지 않음) |
| Office 변환, OCR, AI, 암호화, 양식, 디지털 서명 | 미구현 | UPDF도 상용 SDK(Solid Framework, Tesseract)와 클라우드 LLM을 씁니다. 확장 지점은 6장 참고 |

### 코드 구조

```text
src/core/pdf-ops.ts  순수 함수(바이트 입력 → 바이트 출력): merge, organize, splitEvery, extract/delete/rotate,
                     addWatermark, addPageNumbers, imagesToPdf, get/setMetadata, optimize, applyAnnotations,
                     setBookmarks, addAttachments, cropPages, addHeaderFooter, replacePagesWithImages, sanitize
src/core/text.ts     텍스트 추출, 검색, TXT 내보내기, 문서 점검(inspectDocument), 비교(compareTexts/diffReport)
src/ui/*             i18n(한/영), DOM 유틸, 캔버스 래스터화(한글 텍스트 → PNG)
src/main.ts          앱 상태, 뷰어, 주석 오버레이, 페이지 구성 그리드, 도구 패널 연결
tests/unit           코어 로직 Vitest 테스트(pdf.js로 결과 PDF를 다시 읽어서 검증)
tests/e2e/smoke.mjs  Playwright로 실제 UI를 조작하고 저장한 PDF를 검증
```

핵심 설계 결정은 세 가지입니다.

- **문서는 불변 바이트**: 모든 작업은 `Uint8Array → Uint8Array` 함수이고, 결과로 뷰어를 다시 로드합니다. 그래서 실행 취소는 스냅샷 교체만으로 됩니다.
- **주석은 대기 후 일괄 적용**: 화면에서 자유롭게 추가하고 지울 수 있으며, 저장하거나 다른 작업을 할 때 자동으로 적용합니다.
- **좌표는 PDF 사용자 공간**에 저장합니다(`viewport.convertToPdfPoint`). 그래서 확대/축소와 무관하고 회전된 페이지에서도 정확합니다.

## 6. 향후 확장

1. **OCR**: UPDF도 Tesseract를 씁니다. tesseract.js로 `inspectDocument`의 텍스트 없는 페이지를 인식하고, 보이지 않는 텍스트 레이어를 추가합니다.
2. **AI 요약/번역/채팅**: `extractPageTexts` 결과를 LLM API로 보냅니다(키는 서버에서 관리). UPDF의 `ChatGPTManager`처럼 요약·설명·번역·채팅 요청을 분리합니다.
3. **암호화**: qpdf(wasm)나 서버 측 처리가 필요합니다. 가리기는 이번에 페이지 이미지화 방식으로 구현했고, 텍스트를 남기는 정밀 가리기는 콘텐츠 스트림 편집이 필요합니다.
4. **실제 주석 객체**: 형광펜과 잉크도 `/Highlight`, `/Ink` 주석으로 저장해서 다시 편집할 수 있게 합니다.
5. **Office 변환**: 텍스트 블록 좌표를 이용해 DOCX를 생성합니다(레이아웃 분석 필요).
6. **데스크톱 앱**: Tauri나 Electron으로 감싸서 파일 시스템과 연동합니다.
