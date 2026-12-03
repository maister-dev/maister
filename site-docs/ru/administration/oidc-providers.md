---
title: "Примеры настройки провайдеров входа"
description: "Пошаговые инструкции по подключению локального и продакшен Keycloak, корпоративных OIDC-провайдеров (Entra ID, Okta, Authentik, Authelia, Zitadel), Google OIDC и GitHub OAuth2."
---

Используйте эти готовые схемы для подключения MAIster к популярным
самостоятельно развёрнутым, корпоративным и публичным провайдерам
идентификации. Полный справочник полей и диагностику см. в руководстве
[Единый вход (OIDC и OAuth2)](/ru/administration/oidc-and-sso).

## Что понадобится

- Выберите идентификатор провайдера `<providerId>` (например, `keycloak`,
  `entra`, `okta`, `google` или `github`).
- Зарегистрируйте адрес обратного вызова
  `<AUTH_URL>/api/auth/callback/<providerId>` у провайдера.
- Храните `clientSecret` и `AUTH_SECRET` в хранилище секретов или файле
  окружения хоста, не добавляйте их в Git.

## Локальный Keycloak для разработки

В репозитории MAIster поставляется опциональный оверлей Docker Compose
(`compose.keycloak.yml`) с преднастроенным реалмом `maister`
(`deploy/keycloak/realm-maister.json`) и шаблоном переменных окружения
(`deploy/keycloak/.env.keycloak.example`).

1. Запустите PostgreSQL вместе с контейнером Keycloak для разработки:

   ```bash
   docker compose -f compose.yml -f compose.keycloak.yml up -d
   ```

2. Дождитесь, пока Keycloak станет доступен по адресу `http://localhost:8080`.
3. Перенесите параметры SSO из `deploy/keycloak/.env.keycloak.example` в свой
   локальный `.env` (там уже заданы `MAISTER_AUTH_LOCAL_ENABLED=true`,
   `MAISTER_AUTH_PROVIDERS` с `id: "keycloak"`, `allowInsecureHttp: true`,
   `provisioningMode: "auto_active"`, `roleSyncMode: "sync_on_login"` и
   `projectRolePattern`).
4. Запустите MAIster Web, откройте `http://localhost:3000/login` и нажмите
   **Войти через Keycloak**.

В импортированном тестовом реалме созданы четыре пользователя (учётные данные
только для локальной разработки указаны в `deploy/keycloak/.env.keycloak.example`):

| Логин | Роль / группа в реалме | Результат в MAIster |
| --- | --- | --- |
| `kc-admin` (`kc-admin@maister.local`) | `maister-admin`, `/maister:project:demo:admin` | Автоматически активный глобальный `admin`, переход на `/`, синхронизация роли `admin` в проекте `demo` (если проект создан) |
| `kc-member` (`kc-member@maister.local`) | `maister-member`, `/maister:project:demo:member` | Автоматически активный `member`, переход на `/work`, синхронизация роли `member` в проекте `demo` (если проект создан) |
| `kc-viewer` (`kc-viewer@maister.local`) | `maister-viewer` | Автоматически активный `viewer`, переход на `/work` |
| `kc-unmapped` (`kc-unmapped@maister.local`) | Без сопоставленных ролей реалма | Получает `defaultRole` (либо отклоняется при `requireMappedRole: true`) |

## Продакшен и собственный Keycloak

Для боевого развёртывания по HTTPS создайте отдельный реалм и конфиденциальный
OIDC-клиент вместо тестового реалма разработки:

1. **Создайте конфиденциальный клиент** (например, `maister-web`):
   - **Client authentication:** On (конфиденциальный клиент с секретом).
   - **Standard flow:** включён; **Direct access grants:** выключен.
   - **PKCE Code Challenge Method:** `S256`.
   - **Valid redirect URIs:** `https://maister.example.com/api/auth/callback/keycloak`.
   - **Valid post logout redirect URIs:** `https://maister.example.com/login`.
   - **Backchannel logout URL:** `https://maister.example.com/api/auth/oidc/backchannel-logout/keycloak`.
   - **Backchannel logout session required:** On.
2. **Передавайте роли реалма и группы в ID-токен:**
   - Убедитесь, что scope `roles` включает роли реалма в `realm_access.roles` с
     включёнными флагами **Add to ID token** и **Add to userinfo**.
   - Для синхронизации проектных ролей добавьте маппер **Group Membership** в
     клейм `groups` (без ведущего `/` либо с его учётом в `projectRolePattern`).
3. **Задайте переменные окружения MAIster Web:**

   ```bash
   AUTH_URL=https://maister.example.com
   MAISTER_AUTH_LOCAL_ENABLED=true
   MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED=false
   MAISTER_OIDC_TOKEN_ENCRYPTION_KEY=<32-байтный-ключ-base64>
   MAISTER_AUTH_PROVIDERS='[
     {
       "id": "keycloak",
       "kind": "oidc",
       "name": "Keycloak",
       "issuer": "https://sso.example.com/realms/maister",
       "clientId": "maister-web",
       "clientSecret": "<KEYCLOAK_CLIENT_SECRET>",
       "provisioningMode": "auto_active",
       "linkByEmail": "verified_only",
       "roleSyncMode": "sync_on_login",
       "roleClaims": ["realm_access.roles"],
       "roleMap": {
         "admin": ["maister-admin"],
         "member": ["maister-member"],
         "viewer": ["maister-viewer"]
       },
       "defaultRole": "viewer",
       "projectRoleClaims": ["groups"],
       "projectRolePattern": "^/?maister:project:(?<slug>[a-z0-9-]+):(?<role>owner|admin|member|viewer)$",
       "federatedLogout": true,
       "backchannelLogout": true
     }
   ]'
   ```

4. **Корпоративный центр сертификации:** если собственный Keycloak использует
   внутренний CA, укажите путь к PEM-файлу в `NODE_EXTRA_CA_CERTS` для процесса
   MAIster Web вместо отключения проверки TLS.

## Частные и корпоративные OIDC-провайдеры

### Microsoft Entra ID

Зарегистрируйте веб-приложение в Entra ID с адресом обратного вызова
`<AUTH_URL>/api/auth/callback/entra`, добавьте роли приложения
(`maister.admin`, `maister.member`, `maister.viewer`) и оставьте
`backchannelLogout: false` (поле Logout URL в Entra ID отправляет браузерный
`GET`-запрос front-channel logout, а не `POST` `logout_token` по OIDC
Back-Channel Logout 1.0; `federatedLogout: true` при этом выполняет
RP-Initiated Logout):

```json
[
  {
    "id": "entra",
    "kind": "oidc",
    "name": "Microsoft Entra ID",
    "issuer": "https://login.microsoftonline.com/<TENANT_ID>/v2.0",
    "clientId": "<ENTRA_CLIENT_ID>",
    "clientSecret": "<ENTRA_CLIENT_SECRET>",
    "scopes": "openid email profile",
    "provisioningMode": "auto_active",
    "linkByEmail": "verified_only",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["roles"],
    "roleMap": {
      "admin": ["maister.admin"],
      "member": ["maister.member"],
      "viewer": ["maister.viewer"]
    },
    "defaultRole": "viewer",
    "federatedLogout": true,
    "backchannelLogout": false
  }
]
```

### Okta

Создайте OIDC Web Application в Okta, настройте фильтр клейма `groups` на
сервере авторизации и зарегистрируйте `<AUTH_URL>/api/auth/callback/okta` и
`<AUTH_URL>/login` (sign-out redirect URI):

```json
[
  {
    "id": "okta",
    "kind": "oidc",
    "name": "Okta",
    "issuer": "https://<YOUR_ORG>.okta.com/oauth2/default",
    "clientId": "<OKTA_CLIENT_ID>",
    "clientSecret": "<OKTA_CLIENT_SECRET>",
    "scopes": "openid email profile groups",
    "provisioningMode": "auto_active",
    "linkByEmail": "verified_only",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["groups"],
    "roleMap": {
      "admin": ["maister-admins"],
      "member": ["maister-engineers"],
      "viewer": ["maister-viewers"]
    },
    "requiredGroups": ["maister-admins", "maister-engineers", "maister-viewers"],
    "defaultRole": "viewer"
  }
]
```

### Authentik, Authelia и Zitadel

Самостоятельно развёртываемые OIDC-провайдеры работают по стандартному
discovery с `kind: "oidc"` и PKCE S256:

- **Authentik:** `issuer: "https://auth.example.com/application/o/maister/"`,
  области `openid email profile`, `roleClaims: ["groups"]`.
- **Authelia:** `issuer: "https://auth.example.com"`, области
  `openid email profile groups`, `roleClaims: ["groups"]`.
- **Zitadel:** `issuer: "https://auth.example.com"`. Поскольку встроенный клейм
  `urn:zitadel:iam:org:project:roles` в Zitadel является вложенным JSON-объектом,
  а не плоским массивом строк, сформируйте плоский массив строк через Zitadel
  Action (например, `"maister_roles": ["maister-admin"]`) и укажите его в
  `roleClaims: ["maister_roles"]`.

### Произвольный OIDC с явными адресами эндпоинтов

Если провайдер работает за разделённым внутренним/внешним DNS или не публикует
стандартный OIDC Discovery, укажите эндпоинты явно вместе с `issuer`:

```json
[
  {
    "id": "corp-oidc",
    "kind": "oidc",
    "name": "Корпоративный SSO",
    "issuer": "https://sso.internal.example.com",
    "authorizationUrl": "https://sso.example.com/oauth2/authorize",
    "tokenUrl": "https://sso.internal.example.com/oauth2/token",
    "userinfoUrl": "https://sso.internal.example.com/oauth2/userinfo",
    "jwksUri": "https://sso.internal.example.com/oauth2/jwks",
    "endSessionUrl": "https://sso.example.com/oauth2/logout",
    "clientId": "<OIDC_CLIENT_ID>",
    "clientSecret": "<OIDC_CLIENT_SECRET>",
    "provisioningMode": "auto_active",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["roles"],
    "roleMap": {
      "admin": ["admin"],
      "member": ["member"]
    },
    "defaultRole": "viewer"
  }
]
```

Для входа без discovery укажите и `authorizationUrl`, и `tokenUrl`.
Если адрес токена определяется через discovery, документ должен также
содержать адрес UserInfo, если `userinfoUrl` не задан явно. При явно заданном
`userinfoUrl` MAIster после проверки ID-токена запрашивает профиль по этому
адресу и проверяет совпадение идентификатора пользователя в обоих ответах.
Для issuer с HTTPS все эндпоинты, включая явно заданные, должны использовать HTTPS.

## Публичные OIDC и OAuth2 провайдеры

### Google (OIDC)

Google является OIDC-провайдером (`issuer: "https://accounts.google.com"`).
Поскольку учётную запись Google может создать любой человек, ограничивайте вход
с помощью `allowedDomains` (ваш домен Google Workspace) и/или режима
`provisioningMode: "pending_approval"`:

```json
[
  {
    "id": "google",
    "kind": "oidc",
    "name": "Google",
    "issuer": "https://accounts.google.com",
    "clientId": "<GOOGLE_CLIENT_ID>",
    "clientSecret": "<GOOGLE_CLIENT_SECRET>",
    "scopes": "openid email profile",
    "allowedDomains": ["example.com"],
    "provisioningMode": "pending_approval",
    "linkByEmail": "verified_only",
    "roleSyncMode": "manual",
    "defaultRole": "member",
    "federatedLogout": false,
    "backchannelLogout": false
  }
]
```

Google не предоставляет `end_session_endpoint` и Back-Channel Logout, поэтому
отключите `federatedLogout` и `backchannelLogout`.

### GitHub (OAuth2)

GitHub является OAuth2-провайдером (не OIDC). Задайте `kind: "github"`,
зарегистрируйте callback URL `<AUTH_URL>/api/auth/callback/github` в GitHub
OAuth App и используйте области `read:user user:email` вместе с
`provisioningMode: "pending_approval"` (и при необходимости `allowedDomains`):

```json
[
  {
    "id": "github",
    "kind": "github",
    "name": "GitHub",
    "clientId": "<GITHUB_CLIENT_ID>",
    "clientSecret": "<GITHUB_CLIENT_SECRET>",
    "scopes": "read:user user:email",
    "allowedDomains": ["example.com"],
    "provisioningMode": "pending_approval",
    "linkByEmail": "verified_only",
    "roleSyncMode": "manual",
    "defaultRole": "member"
  }
]
```

> **Предупреждение безопасности:** никогда не настраивайте публичный провайдер
> GitHub или Google с `provisioningMode: "auto_active"` без строгих ограничений
> `allowedDomains` (или ручного одобрения в режиме `pending_approval`).
> Неограниченный `auto_active` позволит любому внешнему пользователю создать
> активную учётную запись в MAIster.

## Критерии успеха и признаки ошибок

- **Несовпадение Redirect URI у провайдера:** проверьте, что в настройках
  провайдера указан точный адрес `<AUTH_URL>/api/auth/callback/<providerId>`,
  включая схему и порт.
- **Роли всегда сбрасываются к `defaultRole`:** включите `LOG_LEVEL=debug` и
  проверьте записи `auth-oidc-claims`, чтобы убедиться, что провайдер передаёт
  ролевой клейм в ID-токен или UserInfo.
- **Ошибка TLS при обращении к собственному IdP:** передайте корпоративный CA
  через `NODE_EXTRA_CA_CERTS` и используйте `https://` в `issuer` (флаг
  `allowInsecureHttp: true` допустим только для локальной разработки).

## Связанные разделы

- [Единый вход (OIDC и OAuth2)](/ru/administration/oidc-and-sso)
- [Пользователи, доступ к проектам и токены API](/ru/administration/users-tokens-and-access)
- [Развёртывание](/ru/operations/deployment)
