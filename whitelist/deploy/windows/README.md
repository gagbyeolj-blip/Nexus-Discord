# 화이트리스트 봇 임시 운영 실행 (Windows 작업 스케줄러)

Nexus 범용 서비스 관리자가 봇을 맡기 전까지 쓰는 **임시** 방식입니다. 작업 등록·운영 서버컴 설치는 별도 승인 뒤에만 합니다.
나중에 범용 관리자로 옮길 때는 이 작업 하나를 비활성화하고, 같은 `run-whitelist-bot.ps1`(또는 `node <봇>\src\main.ts` + `WHITELIST_BOT_CONFIG`)을 관리자가 실행하면 됩니다.

## 파일

| 파일 | 역할 |
|---|---|
| `run-whitelist-bot.ps1` | 봇 1회 실행. 시작마다 로그 파일 1개(`whitelist-bot-<시각>.out.log`/`.err.log`), `-KeepDays`(기본 14)일 지난 로그 삭제, 봇 종료 코드를 그대로 반환 |
| `stop-whitelist-bot.ps1` | 이 봇 폴더의 봇만 정지(명령줄의 `<봇>\src\main.ts` 절대 경로로 식별). `-TaskName`을 주면 작업을 먼저 끝내 자동 재시작을 막음. `-DryRun` 지원 |

## 중복 실행 방지

- 봇 자체가 길드·연결 DB 기준 잠금(named pipe)을 잡습니다. 두 번째 실행은 종료 코드 5로 즉시 끝납니다.
- 작업 설정 "이미 실행 중이면: 새 인스턴스를 시작 안 함"을 함께 씁니다.

## 권장 작업 설정 (제안 — 등록은 승인 후)

- 이름: `Nexus Whitelist Bot`
- 실행 계정: 서버컴의 운영 계정(Agent와 같은 계정). 비밀값 파일을 읽을 수 있는 계정이어야 합니다.
- 트리거: **시스템 시작 시 + 지연 2분** (Agent·Supervisor는 사람이 시작하므로, 그 전에 봇이 먼저 떠도 등록 요청에는 "지금 처리할 수 없음"으로 답하고 아무것도 실행하지 않습니다)
- 동작: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<봇>\deploy\windows\run-whitelist-bot.ps1" -BotDir "<봇>" -ConfigPath "C:\NexusSecrets\whitelist-bot.config.json" -LogDir "C:\NexusBotData\logs"`
- 실패 시 다시 시작: 1분 간격, 최대 999회 (종료 코드 0이 아닌 경우)
- 최대 실행 시간 제한: **사용 안 함**
- 이미 실행 중이면: **새 인스턴스를 시작 안 함**
- 전원: 배터리 조건 해제

## 비밀값

- Discord 봇 토큰·API 토큰은 `config.json`이 가리키는 파일에만 둡니다(명령줄·로그·Git에 없음).
- 비밀값 파일과 `config.json`은 운영 계정·SYSTEM·Administrators만 읽도록 ACL을 제한합니다.

## 정지·재시작

- 정지: `stop-whitelist-bot.ps1 -BotDir <봇> -TaskName "Nexus Whitelist Bot"`
- 시작: `Start-ScheduledTask -TaskName "Nexus Whitelist Bot"`
- 처리 중에 멈춰도 안전합니다. 다시 시작하면 같은 요청 ID로 API 기록에서 결과를 받아 답합니다(2026-11-19 실측).

## 종료 코드

0 정상 정지 · 2 설정 오류 · 3 Discord 로그인 실패 · 4 연결 DB 열기 실패 · 5 이미 실행 중 · 10/11 래퍼: 봇 폴더/설정 파일 없음
