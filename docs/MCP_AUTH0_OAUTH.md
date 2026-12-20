# MCP OAuth cho Petrichor

Nhánh này thêm một listener HTTP trên loopback vào **cùng tiến trình Office**. Mặc định listener tắt. Lần bật đầu chỉ cung cấp `office_status` (số task theo project) và `list_projects` (ID và tên). Hai công cụ lấy dữ liệu theo allowlist và project của agent trong SQLite. Cả hai đều bỏ qua workspace path, prompt, kết quả, tệp và snapshot.

## Resource và mạng

| Thành phần | Giá trị |
| --- | --- |
| Resource, Auth0 API Identifier và JWT audience | `https://your-pc.your-tailnet.ts.net/mcp/` |
| Issuer | `https://your-tenant.us.auth0.com/` |
| PRM do challenge chỉ định | `https://your-pc.your-tailnet.ts.net/.well-known/oauth-protected-resource/mcp/` |
| Backend OAuth mặc định | `127.0.0.1:4819`, cùng DB và cùng instance Office |
| Scope khởi đầu | `office:read` |

Giữ nguyên dấu `/` cuối resource trong ChatGPT, cả hai request OAuth và `aud`. Listener cũng hiểu đường dẫn PRM cùng tên thiếu dấu cuối. Discovery trả về issuer và scope cơ bản. Challenge 401 khai báo URL PRM và scope. Khi gọi một công cụ đã cấu hình nhưng thiếu scope, 403 cho biết scope cần thêm. [Đặc tả MCP Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [RFC 9728 §3](https://www.rfc-editor.org/rfc/rfc9728.html#section-3)

**Phương án Funnel cần Owner duyệt.** Ghi lại cấu hình và backend của hai mount trước khi thay đổi. Cấu hình HTTPS giữ nguyên Host công khai, chuyển đúng hai mount dưới đây. Backend phải nhận nguyên đường dẫn tương ứng. Kiểm tra xung đột với mount metadata thử của Neon trước cutover.

| Mount HTTPS | Target HTTP cục bộ |
| --- | --- |
| `/mcp/` | `http://127.0.0.1:4819/mcp/` |
| `/.well-known/oauth-protected-resource/mcp/` | `http://127.0.0.1:4819/.well-known/oauth-protected-resource/mcp/` |

Hai ánh xạ tương ứng với `tailscale funnel --bg --set-path=/mcp/ http://127.0.0.1:4819/mcp/` và `tailscale funnel --bg --set-path=/.well-known/oauth-protected-resource/mcp/ http://127.0.0.1:4819/.well-known/oauth-protected-resource/mcp/`. Không mount root, toàn bộ `/.well-known/` hay cổng dashboard. Nếu Funnel hiện tại có mount root đến dashboard, cần xử lý cấu hình đang tồn tại trước khi public. Host Guard của listener chỉ nhận host trong resource URL. Listener không mount dashboard, API, static, WebSocket hay login. Nếu Secure Hub đang bật, listener còn áp dụng release gate và HTTPS origin của Hub. Kiểm chứng ingress cục bộ không xác nhận hiện trạng mạng production. [Tailscale Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel)

Tại đúng `/mcp/`, request trống credentials nhận OAuth challenge. Legacy bearer phải khớp chính xác secret do bridge giữ. Header, query và URL token cũ vẫn vào router legacy với các kiểm tra cũ. Khi đã có Authorization, credential lỗi bị từ chối kể cả khi request mang thêm token legacy hợp lệ. OAuth chỉ nhận bearer trong header, không tạo session và không mở SSE. Listener công khai mặc định chặn GET SSE, kể cả khi token legacy hợp lệ. Chỉ bật lại khi chấp nhận việc token xuất hiện trong URL phiên SSE. Secure Hub tiếp tục chặn public legacy MCP khi chế độ này đang bật. Rollback bằng cách khôi phục các mount đã ghi lại, rồi tắt listener OAuth trong lần restart được duyệt.

## Cấu hình staging và danh tính

| Biến trên Office | Giá trị/khi sử dụng |
| --- | --- |
| `MCP_OAUTH_ENABLED` | Mặc định tắt. Chỉ đặt `true` khi duyệt chạy |
| `MCP_OAUTH_PORT` | Mặc định `4819`, khác cổng Office |
| `MCP_OAUTH_ISSUER` | Issuer trong bảng trên |
| `MCP_OAUTH_AUDIENCE`, `MCP_OAUTH_RESOURCE_URL` | Cùng resource chính xác trong bảng trên |
| `MCP_OAUTH_CLIENT_ID` | Client ID của Regular Web Application đã đăng ký |
| `MCP_OAUTH_ALLOWED_SUBJECT` | Auth0 user ID chính xác của người được cấp quyền, nhập riêng |
| `MCP_OAUTH_AGENT_ID` | Bắt buộc đặt rõ `nhang`. Agent phải tồn tại |
| `MCP_OAUTH_PROJECT_IDS` | Danh sách ID project cụ thể, phân cách bằng dấu phẩy. Rỗng trả danh sách trống |
| `MCP_OAUTH_AGENT_IDS` | Danh sách agent đích cụ thể cho bộ công cụ mở rộng. Kiểm tra project hiện tại của agent trong DB |
| `MCP_OAUTH_EXTENDED_READS` | Mặc định tắt. Bật để đăng ký thêm các công cụ có project |
| `MCP_OAUTH_COMMUNICATION_ENABLED` | Mặc định tắt. Mở nhóm scope `office:communicate` |
| `MCP_OAUTH_WRITES_ENABLED` | Mặc định tắt. Ghi còn phụ thuộc scope, RBAC, project, chính sách Hub và chế độ read-only hiện tại |
| `MCP_OAUTH_PUBLIC_LEGACY_SSE` | Mặc định tắt. Giá trị `true` cho phép GET SSE với credential legacy hợp lệ |
| `MCP_OAUTH_EVENTS_ENABLED` | Mặc định tắt. Đặt `true` cùng cờ communication để công bố và gửi webhook |
| `MCP_OAUTH_EVENTS_ALLOWED_CALLBACK_HOSTS` | Tên host chính xác, phân cách bằng dấu phẩy. Khi để trống chỉ chấp nhận đích HTTPS có địa chỉ IP công khai |
| `MCP_OAUTH_EVENTS_VAULT_HEX` | Bắt buộc khi bật Events. Cấp khóa 32 byte dưới dạng đúng 64 ký tự hex và sao lưu khóa an toàn cùng DB. Để giữ các subscription cũ, cấu hình cùng khóa đã xác minh trước khi khởi động lại. |
| `MCP_OAUTH_ALLOWED_ORIGINS` | Mặc định rỗng. Request có Origin chỉ được nhận khi khớp mục cụ thể |

Resource server chỉ cần khóa công khai từ JWKS của issuer. Nó kiểm RS256, chữ ký, issuer, audience, exp, sub, client ID (`azp` hoặc `client_id`) và giao giữa `scope` với mảng RBAC `permissions`. OAuth không nhận client secret, shared token hay sender do người gọi tự khai. Cặp Auth0 subject/client được ánh xạ vào agent `nhang`. Người hoặc ứng dụng khác dùng cùng phiên ủy quyền có thể có cùng danh tính này. Claim `sub` của người dùng không chứng minh một Dot duy nhất.

## Quyền thực thi

| Nhóm | Hành vi |
| --- | --- |
| `office:read` cơ bản | `office_status`, `list_projects` |
| `office:read` mở rộng | Task list/get chỉ trả ID, project, agent, trạng thái, thời gian tạo. Route chỉ đề xuất agent trong tập ứng viên. Artifact list trả ID và tên từ Hub |
| `office:communicate` mở rộng | Feed và inbox giới hạn theo project, người gửi và người nhận. Inbox cố định người nhận là `nhang` |
| Ghi khi bật riêng | Send lưu một thông báo INFO cho agent hợp lệ theo idempotency key. Khi có subscription phù hợp, sự kiện được gửi tới callback. Artifact external chỉ ghi card cho nhà cung cấp HTTPS được project cho phép, không tải dữ liệu |
| `office:dispatch`, `office:manage` | Assign/retry không được đăng ký kể cả khi JWT có cả hai scope. Worker nhận task có thể chạy tool bằng quyền riêng, và tuyến hiện có chưa ép được execution policy của OAuth lên worker |

Cả legacy và OAuth dùng cùng allowlist Origin. Preflight OPTIONS trả Origin khớp và `Vary: Origin`. Client không gửi Origin vẫn kết nối được. Listener nhận tối đa 300 yêu cầu mỗi phút, kiểm tra đồng thời tối đa 12 JWT và ghi tối đa 12 bản audit từ chối mỗi phút. Credential legacy được xác thực trước khi phân tích JSON 4 MiB.

Giới hạn dùng chung cho cặp subject/client là 90 POST xác thực mỗi phút và 6 lần thử gọi công cụ ghi mỗi phút cho mỗi tiến trình. Khởi động lại làm mới bộ đếm. Hub nhận principal kiểu agent và quyền `hub:read`, `message:send`, `artifact:read` hoặc `artifact:upload` tương ứng. Task ID được đối chiếu với project thực trong DB trước khi trả dữ liệu. Audit gọi tool ghi actor, tên tool đã tra allowlist, project đã xác thực khi có và kết quả. Không ghi JWT, header, body, prompt hay nội dung tin nhắn.

## Nhắng nhận và hoàn thành công việc

Với scope `office:communicate` và cờ communication, `office_worker_inbox({projectId,limit})` đọc task queued/running gán đúng cho Nhắng trong project được phép. Mỗi mục có taskId, projectId, title, prompt đã che bí mật (tối đa 2.000 ký tự), status, createdAt và claimedAt khi có. Hai tool worker không cần bật extended reads hoặc cho phép truy cập agent khác.

`office_worker_complete({projectId,taskId,key,status,result})` cần thêm cờ writes và bridge cho phép ghi. Status là `done` hoặc `failed`. Result dài 1–2.000 ký tự sau khi trim. Với kết quả `OK`, tool lưu kết quả vào SQLite và giải phóng adapter đang chờ. Khi không có adapter chờ, DB chỉ chấp nhận task còn queued/running. Worker complete và `office_artifact_external` đều yêu cầu key khớp `^[\w.-]{8,100}$`. Cùng actor, project, tool và key trả kết quả đã lưu cho cùng nội dung. Nội dung khác trả HTTP 409.

## MCP Events và Dot

`initialize` và `server/discover` công bố capability `events` khi bật tính năng. Client có scope communication gọi `events/list`, sau đó `events/subscribe` với name, arguments và delivery gồm mode webhook, HTTPS URL và secret Standard Webhooks. Hai sự kiện công bố chỉ mang ID để client đọc thêm qua tool được cấp quyền.

| Event | Arguments | Dữ liệu bổ sung trong webhook |
| --- | --- | --- |
| `office.task.assigned` | projectId, agentId bằng `nhang` | taskId, sau khi adapter đưa task vào hàng chờ |
| `office.message.created` | projectId, recipientId bằng `nhang` | messageId, sau khi Hub lưu thông báo agent hợp lệ |

### Duyệt phát hành webhook theo commit

Owner tạo khóa Ed25519 trên máy ký ngoại tuyến, trong thư mục riêng ngoài repo mà tài khoản chạy Office và Bridge không thể đọc. Trên Windows, giới hạn ACL của thư mục cho tài khoản Owner trước khi tạo khóa. Lệnh sau in khóa công khai dạng base64 SPKI DER và tạo file khóa riêng mới ở đường dẫn do Owner chọn.

```powershell
node --import tsx scripts/sign-oauth-events-approval.ts --keygen --key "$HOME/owner-keys/events.pem"
```

Đặt giá trị công khai vào biến môi trường khởi động `MCP_OAUTH_EVENTS_APPROVER_PUBLIC_KEY` của Office. Office cũng nhận PEM `PUBLIC KEY`. Tiến trình ghim khóa khi khởi động. Thiếu khóa, sai định dạng hoặc sai loại khóa đều đóng gate. Khóa riêng chỉ nằm trên máy ký. Giữ cấu hình khởi động và mã chạy trong quyền quản lý của Owner.

Owner lấy SHA đang chạy qua `GET /api/mcp-oauth/events-gate`, đối chiếu với commit đã review và ký trên máy ngoại tuyến. Truyền đúng từng ký tự của `MCP_OAUTH_RESOURCE_URL`, kể cả dấu gạch chéo cuối. Ví dụ sau cấp quyền trong hai giờ.

```powershell
$reviewedSha = Read-Host "SHA đã review (40 ký tự)"
node --import tsx scripts/sign-oauth-events-approval.ts --sign --key "$HOME/owner-keys/events.pem" --sha $reviewedSha --resource https://office.example/mcp/ --ttl-hours 2
```

Gửi nguyên JSON `{payload, signature}` từ stdout làm body của `POST /api/mcp-oauth/events-gate` với `Content-Type: application/json`. GET, POST và DELETE đều yêu cầu kết nối loopback cùng header `x-owner-token` của orchestration. Chữ ký Ed25519 bao phủ JSON UTF-8 thu gọn với thứ tự trường `version` (1), `scope` (`mcp-oauth-events`), `commitSha`, `resourceUrl`, `issuedAt`, `expiresAt` và `nonce`. Thời gian tính bằng mili giây Unix, thời hạn tối đa 7 ngày, nonce gồm 16–64 chữ hoặc số ASCII. POST trả 403 nếu xác minh thất bại.

Trước challenge, lần giao đầu và mỗi lần retry, Office xác minh lại chữ ký lưu trong SQLite, SHA, resource, thời hạn và trạng thái Git. Dòng duyệt cũ thiếu chữ ký giữ gate đóng. `DELETE` xóa dòng ngay và chặn retry kế tiếp. Người giữ bản sao phê duyệt đã ký còn hạn có thể khôi phục nó cho cùng SHA và resource nếu có quyền ghi DB. Chọn thời hạn ngắn. Để vô hiệu hóa mọi chữ ký cũ ngay cả khi DB bị khôi phục, thay khóa công khai và khởi động lại Office.

Git phải sạch cả lúc khởi động lẫn lúc kiểm tra, với cùng HEAD. Mọi file tracked phải có tiền tố `H ` trong `git ls-files -v`. Diff raw so với HEAD của cả working tree và index phải trống. Trong `src`, `scripts`, `public`, `package.json`, `package-lock.json` và `tsconfig.json`, cả file untracked lẫn ignored đều đóng gate. Ngoại lệ duy nhất trong status toàn repo là thư mục untracked `.worktrees` ở gốc. Office kiểm tra loại thư mục, đường dẫn thực và danh sách tracked bên dưới, đồng thời từ chối symlink hoặc junction. Lỗi kiểm tra Git hoặc filesystem đóng gate. Challenge bị chặn trả `challenge_failed`, còn delivery bị chặn ghi `remote_gate_closed`.

Khi Secure Hub tắt, gate độc lập cho phép dùng MCP Bridge legacy qua loopback hoặc HTTPS công khai và OAuth Nấc A theo cấu hình hiện có. Khi Secure Hub bật, webhook còn phải qua điều kiện phát hành hiện hành của Hub, gồm `HUB_REMOTE_ENABLED=true` và phê duyệt SHA trong `hub_remote_gate`.

Office ký challenge dùng một lần, đợi HTTP 2xx có JSON trả lại chính xác challenge rồi lưu subscription trong SQLite, mã hóa secret bằng AES-256-GCM. Subscription hết hạn sau 24 giờ. Gửi lại cùng bộ lọc và URL để gia hạn, hoặc dùng `events/unsubscribe` với name, arguments và delivery gồm mode và URL để hủy. Mỗi callback có timeout 10 giây, không theo redirect. Office kiểm tra địa chỉ đích tại thời điểm kết nối và giữ kiểm tra TLS theo hostname gốc. Payload tối đa 256 KiB. Khi nhận 408, 429 hoặc 5xx, Office thử lại tối đa hai lần với cùng eventId. HTTP 410 xóa subscription. Audit ghi `delivered_2xx`, `delivery_failed` hoặc `no_active_subscription`. Delivery không có replay sau thời gian mất kết nối.

Để kiểm chứng trên workspace thật, Owner kết nối plugin đã cấp scope, rescan tools/events, chọn Dot hoặc chat chạy trên cloud rồi yêu cầu theo dõi task của Nhắng trong project cụ thể. Kiểm tra lần lượt subscription, challenge, callback 2xx, hành động của Dot và kết quả task trong Office. Chỉ callback 2xx xác nhận đích đã nhận webhook. Workspace phải cho phép plugin và tác vụ theo sự kiện. [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

## Các bước chỉ Owner thực hiện

1. **Auth0.** Trong Tenant Settings → Advanced, kiểm tra **Resource Parameter Compatibility Profile**. ChatGPT gửi `resource` ở cả authorize và token. Profile cho Auth0 sử dụng giá trị này làm audience. Nếu cần bật trên tenant dùng chung, duyệt tác động tenant-wide trước. Giữ API Identifier hiện tại, RS256, RBAC và Add Permissions in Access Token. Kiểm tra user-delegated grant của ứng dụng và role của test user cho `office:read`. Bốn permission đã khai báo trên API có thể tiếp tục tồn tại. [Auth0 hướng dẫn cho MCP](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)
2. **Duyệt triển khai.** Yêu cầu security review độc lập theo SHA, chọn project được phép, xác nhận mapping vào agent hiện có, rồi phê duyệt cấu hình read-only, restart và hai mount. Từ phía public, xác nhận PRM 200 đúng resource, `/mcp/` trống credentials trả 401 đúng challenge, và root, dashboard, `/api`, `/ws` không hiển thị. So sánh một lần initialize của client legacy hiện hữu trước/sau cutover qua kênh riêng.
3. **ChatGPT web.** Trong workspace có quyền tạo custom MCP, mở Plugins → **Add custom MCP server**, nhập URL resource chính xác, chọn OAuth với client đã đăng ký, Authorization Code + PKCE S256 và `client_secret_post`. Nhập client secret trực tiếp vào UI nơi ChatGPT lưu credential. Sao chép **đúng redirect URI hiển thị** sang Allowed Callback URLs của đúng ứng dụng Auth0 rồi lưu. Khi metadata đủ điều kiện RFC 9207, OpenAI dùng `https://chatgpt.com/connector_platform_oauth_redirect`; chế độ callback riêng dùng `https://chatgpt.com/connector/oauth/{callback_id}`. Không nhập placeholder hoặc wildcard. [ChatGPT custom MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Quy tắc callback](https://developers.openai.com/plugins/build/auth) · [Registered client và client secret post](https://developers.openai.com/plugins/build/plugins)
4. **Consent và chấp nhận.** Liên kết test user, xem các scope thực tế trong màn hình consent, thử cả hai công cụ bằng draft và so project với allowlist. Scope cho công cụ đợt đầu là `office:read`; các OAuth/OIDC scope bổ sung mà giao diện có thể yêu cầu cần được đánh giá riêng. `offline_access` liên quan đến refresh token và phụ thuộc cài đặt refresh/offline của ứng dụng/API. Nếu không dùng refresh token, có thể phải đăng nhập lại sau expiry. Khi Owner duyệt mở rộng, cấp scope tương ứng cho user và kết nối, ủy quyền lại và refresh danh sách tool. Tool list lọc theo scope thực sự đã cấp. Chỉ publish khi chấp nhận kết quả và phạm vi. [OpenAI OAuth](https://developers.openai.com/plugins/build/auth)
5. **Dots.** OpenAI xác nhận Dot dùng được các app đã kết nối trong ChatGPT. Chưa có xác nhận cho tổ hợp Dot, custom MCP draft này và workspace của Owner. Kiểm tra trực tiếp bằng cách chọn app trong Dot và gọi `list_projects`, đối chiếu thời điểm audit. Việc cùng user gọi thành công trong ChatGPT không đủ để xác nhận Dot. [OpenAI Dots](https://openai.com/security-and-privacy/dots-privacy/)

## Bằng chứng và giới hạn

OIDC discovery công khai của issuer trả đúng issuer, authorization code, S256, client secret post, RFC 9207 issuer response và offline access. Metadata tenant không xác nhận cài đặt của từng application, role/RBAC, compatibility profile, callback đã lưu, hoặc token exchange của tài khoản. [OIDC discovery của tenant](https://your-tenant.us.auth0.com/.well-known/openid-configuration)

Listener hỗ trợ discovery `server/discover` cho revision `2026-07-28` và handshake `initialize` cho revision này cùng 2025-11-25, 2025-06-18, 2025-03-26. [Streamable HTTP và tương thích](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

Test `node --import tsx --test scripts/mcp-oauth.test.ts` dùng JWKS tự sinh, SQLite trong RAM, thư mục tạm và port loopback động. Nó gọi router legacy thật. Smoke riêng đã khởi động entry point `src/server.ts` bằng DB tạm, hai port động, không egress. Discovery trả 200, challenge trả 401, legacy ping trả 200, còn root, API và WebSocket path trả 404 trên listener mới. Kiểm thử này không đăng nhập Auth0/ChatGPT và không khảo sát Funnel production.

Đối chiếu Git chỉ đọc tại `lab/dot-events-20261215@ba78eb0` cho thấy lab có bootstrap PRM, private tunnel và callback riêng. `integration/issue19-m1@7011a51` thay API task/orchestration tại `server.ts` và `office.ts`. Nhánh OAuth không nhập bootstrap, dữ liệu hay các thay đổi của hai nhánh đó.
