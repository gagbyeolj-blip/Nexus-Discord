# 화이트리스트 봇 (Nexus-Discord / whitelist)

Discord의 화이트리스트 채널에 마인크래프트 닉네임을 한 줄 올리면, 서버컴의 Server-Nexus Main Agent 로컬 API(`whitelist.v1`, 127.0.0.1)로 등록을 요청하고 결과를 답글로 알려 주는 봇입니다. 한 사람당 닉네임 하나이며, 관리자는 `/닉네임 추가`·`/닉네임 삭제`로 대신 등록하거나 삭제합니다.

```
#화이트리스트 메시지 "Steve"
  → 봇: 채널·작성자 역할·닉네임 형식 검사
  → POST http://127.0.0.1:<포트>/v1/whitelist/requests   (전용 토큰, requestId = dc-<채널ID>-<메시지ID>)
  → Main Agent → Supervisor → Paper 콘솔 `whitelist add Steve`
  → 봇: 결과 답글 + 반응(✅ ❌ ⏸ ⚠️ 🚫)
```

- 봇은 **서버컴에서** 실행합니다. API가 127.0.0.1에서만 받기 때문입니다.
- 봇이 하는 일은 **등록(채널·관리자)과 삭제(관리자)**뿐입니다. 목록 조회·임의 콘솔 명령은 없습니다.
- API 명세: Server-Nexus의 `docs/MINECRAFT_WHITELIST_API.md`

## 1. 필요한 것

- Node.js 24 이상. TypeScript를 빌드 없이 바로 실행합니다(Node의 타입 제거 기능).
- Discord 봇
  - Developer Portal → Bot → **Message Content Intent 켜기** (메시지 본문을 읽어야 함)
  - 초대 범위: `bot` + `applications.commands`(슬래시 명령 등록)
  - 초대 권한: 채널 보기, 메시지 보내기, 메시지 기록 보기, 반응 추가
- Server-Nexus Main Agent에서 화이트리스트 API를 켜야 합니다:
  - `WHITELIST_API_ENABLED=true`, `WHITELIST_API_PORT`, `WHITELIST_API_TOKEN_FILE`
  - 같은 토큰 파일을 봇의 `api.tokenFile`로 지정합니다.

## 2. 설정

`config.example.json`을 `config.json`으로 복사해 채웁니다. `config.json`과 토큰 파일은 Git에 올라가지 않습니다(`.gitignore`).

| 키 | 필수 | 설명 |
|---|---|---|
| `discordTokenFile` | O* | Discord 봇 토큰 한 줄이 든 파일의 **절대 경로**. *대신 환경 변수 `DISCORD_BOT_TOKEN`도 가능합니다. |
| `guildId` | O | Discord 서버 ID |
| `channelIds` | O | 화이트리스트 채널 ID 목록 |
| `allowedRoleIds` | O | 등록을 허용할 역할 ID 목록. 이 중 하나라도 있어야 처리합니다(채널 쓰기 권한과 별도로 봇이 다시 검사). |
| `adminRoleIds` | X | `/닉네임 추가`·`/닉네임 삭제`를 쓸 수 있는 역할 ID 목록. Discord **관리자(Administrator) 권한**이 있는 사람은 이 설정과 관계없이 쓸 수 있습니다. |
| `alertChannelId` | X | UNKNOWN·실패·설정 오류를 알릴 관리자 채널. 이 알림은 아무도 멘션하지 않습니다. |
| `serverId` | O | Server-Nexus의 serverId (예: `paper-main`) |
| `api.port` | O | Main Agent의 `WHITELIST_API_PORT` |
| `api.tokenFile` | O | Main Agent의 `WHITELIST_API_TOKEN_FILE`과 같은 파일 |
| `databaseFile` | X | 닉네임 ↔ Discord 사용자 연결 기록(SQLite) 파일의 절대 경로. 기본: 봇 폴더의 `data\whitelist-bot.db` (Git 제외) |
| `registerCommands` | X | 시작할 때 길드에 `/닉네임` 명령을 등록·갱신할지. 기본 `true` |
| `catchUpMinutes` | X | 답하지 못한 최근 메시지를 찾아 처리하는 범위(분). 봇이 시작할 때, 재접속할 때, 실행 중 1분마다 확인합니다. 기본 10, 0이면 끔 |
| `userCooldownSeconds` | X | 같은 사람의 연속 요청 간격. 기본 10 |
| `pollTimeoutSeconds` | X | 결과가 PENDING일 때 기다리는 최대 시간. 기본 300 |

설정 파일 위치는 환경 변수 `WHITELIST_BOT_CONFIG`로 바꿀 수 있습니다(기본: 실행 폴더의 `config.json`).

## 3. 실행

```powershell
cd C:\Users\agcks\Desktop\개발\vs\Nexus-Discord\whitelist
npm install
npm start
```

- 시작할 때 API 연결과 토큰을 확인하고 로그에 남깁니다(`whitelist API reachable, token accepted`).
- 길드·채널·역할·채널 권한을 확인해 문제가 있으면 `setup:` 로그로 남깁니다.
- 로그는 JSON 한 줄씩 stdout으로 나갑니다. 토큰과 메시지 원문은 남기지 않습니다(ID·닉네임·결과 코드만).
- 슬래시 명령은 3초 안에 응답해야 하므로, 봇은 Discord REST 연결을 열어 두고 15초마다 가벼운 조회(`GET /gateway`)로 유지합니다. 실패하면 `discord REST keep-warm failed` 로그가 남습니다.
- **한 PC에서 같은 길드·같은 연결 DB로는 봇이 하나만 실행됩니다.** 이미 실행 중이면 새 프로세스는 `another whitelist bot is already running` 로그를 남기고 종료 코드 5로 끝납니다. 잠금은 로컬 named pipe라 프로세스가 어떻게 끝나든 OS가 풀어 줍니다(남는 잠금 파일 없음).
- 종료 코드: 2 설정 오류, 3 Discord 로그인 실패, 4 연결 DB 열기 실패, 5 이미 실행 중. 0은 정상 정지(Ctrl+C·SIGTERM)입니다.
- **stdin 정상 종료:** stdin으로 한 줄 `shutdown`을 받으면 Ctrl+C·SIGTERM과 같은 경로로 정상 종료합니다(종료 코드 0). Windows에서 신호를 보낼 수 없는 프로세스 관리자(Server-Nexus Supervisor의 서비스 `bot.whitelist`)용입니다. 다른 줄은 무시하고(내용은 로그에 남기지 않음), stdin이 닫히거나 오류가 나도 봇은 계속 실행합니다(`src/stdinControl.ts`).

## 4. 동작

| 상황 | 봇 처리 | 반응 |
|---|---|---|
| 다른 채널·봇·웹훅 메시지 | 무시 | — |
| 허용 역할 없음 | 거절 안내, API 호출 안 함 | 🚫 |
| 관리자가 쓴 글 중 닉네임 형식이 아닌 것(공지 등) | **답하지 않고 무시**, API 호출 안 함 | — |
| 닉네임이 아님(두 단어, 여러 줄, 특수문자, 3자 미만·16자 초과) | 형식 안내, API 호출 안 함 | ❌ |
| 같은 사람이 처리 중이거나 쿨다운 안 | 잠시 후 안내, API 호출 안 함 | ⏸ |
| **이미 다른 닉네임을 등록한 사람**(1인 1닉네임) | "추가 등록은 관리자에게 요청" 안내, API 호출 안 함 | ⏸ |
| 다른 사용자가 이미 등록한 닉네임(봇 기록 기준) | 닉네임 재확인·관리자 문의 안내, **API 호출 안 함**, 관리자 채널 알림 | ⚠️ |
| `ADDED` | 등록 완료 + **등록자 기록** | ✅ |
| `ALREADY` — 본인이 등록했던 닉네임 | 이미 본인 명의로 등록됨 | ✅ |
| `ALREADY` — 봇 기록에 주인이 없음(봇 이전 등록, 관리자 수동 등록 등) | 닉네임 재확인·관리자 확인 요청 안내, 관리자 채널 알림. 요청자를 주인으로 기록하지 **않음** | ⚠️ |
| `NOT_FOUND` | 닉네임을 찾지 못함. Paper의 계정 조회가 일시적으로 실패해도 같은 응답이 나오므로 재시도를 안내 | ❌ |
| `SERVER_OFFLINE` / `BUSY` / `NOT_OWNER` | 서버 꺼짐 / 다른 작업 중 / 처리 불가 → 나중에 다시 올려 달라고 안내 | ⏸ |
| `UNKNOWN`, `FAILED`, 결과 지연, API 연결 실패, 설정 오류 | 관리자 문의 안내 + 관리자 채널 알림 | ⚠️ / ❌ |

**성공으로 표시하는 결과는 `ADDED`와, 본인이 등록했던 닉네임의 `ALREADY`뿐입니다.**

### 등록자 기록 (닉네임 ↔ Discord 사용자)

나중에 `/닉네임 변경` 같은 명령에서 "그 닉네임을 등록한 사람만 바꿀 수 있게" 하려고, 누가 어떤 닉네임을 등록했는지 봇이 기록합니다(`src/linkStore.ts`, SQLite).

- **주인 판단 기준은 Discord 사용자 ID**입니다. 사용자명과 서버 표시 이름은 등록 당시 값을 참고용으로 함께 저장합니다(이름은 바뀔 수 있음).
- `player_links` 표 — 닉네임당 한 줄(대소문자 무시)
  - `OWNED`: 봇으로 등록(서버 응답 ADDED)한 사람, 또는 관리자가 `/닉네임 추가`로 지정한 사람이 주인. `registered_by`에 처리한 사람(본인 또는 관리자) ID를 남깁니다.
  - `NEEDS_ADMIN`: 이미 화이트리스트에 있던 닉네임. 주인 없음, 마지막으로 요청한 사람만 참고로 남김(관리자 확인 대기)
  - 함께 저장: 사용자 ID·사용자명·표시 이름, 길드·채널·메시지 ID, requestId, 시각
- `player_link_events` 표 — 등록·거절·확인 필요·관리자 지정·관리자 삭제 이력(처리한 사람 ID 포함, 수정하지 않고 계속 추가)
- 후속 명령에서 쓸 함수: `ownerOf(닉네임)` → 주인 사용자 ID 또는 null, `ownedBy(사용자ID)` → 그 사람이 등록한 닉네임 목록, `events(닉네임)` → 이력
- 기록을 읽을 수 없으면 등록 요청을 보내지 않습니다. 등록은 됐는데 기록 저장만 실패하면 사용자에게는 등록 완료로 안내하고 관리자 채널에 알립니다.
- 이 기록은 봇 쪽 기록입니다. 봇 도입 전부터 화이트리스트에 있던 사람은 주인이 없으며(`NEEDS_ADMIN`), 관리자가 `/닉네임 추가`로 주인을 지정합니다.

### 관리자 명령

| 명령 | 동작 |
|---|---|
| `/닉네임 추가 사용자:@멤버 닉네임:Steve` | 그 멤버 명의로 등록합니다. **1인 1닉네임 제한을 받지 않습니다**(한 사람에게 여러 닉네임 가능). 이미 화이트리스트에 있고 주인이 없던 닉네임이면 그 멤버를 주인으로 지정합니다. 다른 멤버 명의의 닉네임이면 거절합니다(먼저 삭제). |
| `/닉네임 삭제 사용자:@멤버 닉네임:Steve` | 서버 화이트리스트에서 `whitelist remove`로 삭제하고 등록 기록을 지웁니다. 기록상 주인과 멘션한 멤버가 다르면 거절합니다. 원래 화이트리스트에 없었으면 기록만 정리합니다. |

- 관리자 = Discord 관리자(Administrator) 권한 또는 `adminRoleIds` 역할. 명령은 모두에게 보이지만, 봇이 실행할 때마다 다시 검사하고 관리자가 아니면 본인에게만 보이는 거절 메시지를 보냅니다(후속 `/닉네임 변경`을 같은 명령 아래에 두기 위함).
- 결과는 채널에 공개로 답하고, 대상 멤버를 멘션합니다. `alertChannelId`가 있으면 모든 관리자 처리를 감사 기록으로 남깁니다.
- 서버가 꺼져 있거나 결과가 불명이면 기록을 바꾸지 않습니다. 삭제는 화이트리스트에서 빼는 것이며, 이미 접속 중인 플레이어를 내보내지는 않습니다.
- 슬래시 명령은 봇이 시작할 때 설정한 길드에 `/닉네임` 하나만 등록·갱신합니다(다른 명령은 건드리지 않음).

### 중복·재시도 원칙

- 메시지 하나 = `requestId` 하나(`dc-<채널ID>-<메시지ID>`). API가 이 키로 멱등 처리합니다.
- 연결 실패·429·5xx일 때는 **같은 requestId로** 최대 3번 다시 보냅니다(2·5·10초 간격). 같은 키이므로 두 번 등록되지 않습니다.
- 봇은 `retry:true`를 쓰지 않습니다. 다시 시도하려면 사용자가 닉네임을 새로 올립니다(새 requestId).
- 서버가 꺼져 있을 때 요청을 쌓아 두었다가 나중에 등록하지 않습니다.
- 봇이 재시작되면, `catchUpMinutes` 안에 올라왔지만 봇 반응이 없는 메시지를 다시 처리합니다. 이미 처리된 요청은 API가 기록된 결과를 돌려주므로 다시 실행되지 않습니다.

## 5. 시험

```powershell
npm test         # Node 내장 테스트 러너, 외부 서비스·Discord 연결 없음
npm run typecheck
```
