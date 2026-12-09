# macOSify — оболочка в стиле macOS для Windows (с полной отменой)

[English version below](#english)

macOSify придаёт Windows 10 и 11 вид рабочего стола macOS: обои Sonoma,
тёмная тема, синий акцент macOS, панель задач по центру и прозрачная, плавающий
док с лаунчером в стиле Spotlight. Это один скрипт PowerShell с небольшим окном
на WinForms, который ставит только бесплатные открытые компоненты через `winget`,
и **запоминает каждое изменение, чтобы вернуть Windows в исходное состояние**.

* Ничего не происходит, пока вы не нажмёте **«Применить тему»**.
* Перед первой записью в реестр текущие обои и прежние значения всех
  затрагиваемых ключей сохраняются в `%LOCALAPPDATA%\macOSify\state.json`.
* **«Вернуть Windows»** проигрывает этот файл в обратном порядке: пакеты
  удаляются, значения реестра возвращаются с исходным типом, а те, которых
  раньше не было, удаляются (а не обнуляются); обои возвращаются на место.

## Языки интерфейса

Приложение говорит на **шести языках**: английский, русский, немецкий,
китайский (упрощённый), японский и корейский.

| Код | Язык | Файл |
|---|---|---|
| `en` | English | `lang\en.txt` |
| `ru` | Русский | `lang\ru.txt` |
| `de` | Deutsch | `lang\de.txt` |
| `zh` | 简体中文 | `lang\zh.txt` |
| `ja` | 日本語 | `lang\ja.txt` |
| `ko` | 한국어 | `lang\ko.txt` |

Язык выбирается по языку системы (для китайского `zh-CN`, `zh-Hans`, `zh-TW` и
`zh-Hant` все сводятся к `zh`), переключается значком **EN >** в шапке окна —
он идёт по кругу EN → RU → DE → ZH → JA → KO — и задаётся вручную:

```powershell
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Language de
```

Переводы лежат в `lang\<код>.txt` в формате `Ключ=Текст`. Чтобы добавить язык,
достаточно положить рядом ещё один файл: код менять не нужно, а недостающие
строки автоматически берутся из английского. Файлы должны быть в UTF-8 без BOM.

## Требования

| | |
|---|---|
| Windows | Windows 10 21H2 или новее, Windows 11 |
| PowerShell | 5.1 (встроенный), PowerShell 7 тоже работает |
| Пакетный менеджер | [`winget`](https://learn.microsoft.com/windows/package-manager/) / App Installer |
| Права | администратор (лаунчер сам запросит повышение) |
| Диск | ~5 МБ на скрипт и обои плюс сами пакеты |

Если `winget` нет, обои и настройки реестра всё равно применяются, а каждый
пакетный модуль сообщает об одной понятной ошибке вместо падения всего запуска.

## Установка

1. Скачайте репозиторий (*Code → Download ZIP*) и распакуйте в постоянное
   место, например `C:\Tools\MacOS_Theme`.
2. Двойной щелчок по **`Launch.cmd`** — скрипт сам попросит права администратора.
3. Отметьте нужные модули и нажмите **«Применить тему»**.
4. Выйдите из системы или дайте приложению перезапустить Проводник — изменения
   панели задач появятся после этого.

`Launch.cmd`, `Uninstall.cmd`, `MacOSify.ps1`, папки `assets` и `lang` должны
лежать вместе: пути ищутся относительно скрипта.

### Модули

| Id | Что делает | По умолчанию |
|---|---|---|
| `core` | Обои Sonoma (режим 10/0), тёмная тема, прозрачность, акцент `#0A84FF` | вкл |
| `taskbar` | Панель задач по центру, без виджетов, чата и обзора задач, поиск иконкой | вкл |
| `seelen` | [Seelen UI](https://github.com/eythaann/Seelen-UI): плавающий док, панель сверху, лаунчер | вкл |
| `translucenttb` | [TranslucentTB](https://github.com/TranslucentTB/TranslucentTB) с пресетом акрила | вкл |
| `mica` | [Mica for Everyone](https://github.com/MicaForEveryone/MicaForEveryone) для подложки окон | вкл |
| `powertoys` | [Microsoft PowerToys](https://github.com/microsoft/PowerToys) (FancyZones, Run) | выкл |
| `windhawk` | [Windhawk](https://windhawk.net/) для дальнейшей доработки оболочки | выкл |

Пакеты ставятся командой `winget install --id <id> --exact --silent`, и при
восстановлении удаляются только те, что поставил macOSify.

## Командная строка

```powershell
# окно приложения
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1

# применить всё без интерфейса, по-русски
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Apply -Language ru

# только два модуля
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Apply -Only core,taskbar

# отменить последнее применение
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Restore

# версия (права администратора не нужны)
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Version
```

| Ключ | Действие |
|---|---|
| `-Apply` | Применить без окна |
| `-Restore` | Отменить последнее применение и выйти |
| `-Only core,taskbar` | Подмножество модулей для `-Apply` |
| `-Language en\|ru\|de\|zh\|ja\|ko` | Язык интерфейса (по умолчанию — язык системы) |
| `-Version` | Версия, адрес проекта и лицензия. Не требует повышения прав |
| `-KeepOpen` | Ждать Enter перед закрытием (используется в `.cmd`) |
| `-NoElevate` | Не пытаться перезапуститься с правами администратора |
| `-NoRestorePoint` | Не создавать точку восстановления |
| `-NoExplorerRestart` | Не перезапускать Проводник в конце |

Коды выхода: `0` — успех, `2` — часть модулей с ошибкой, `1` — скрипт не смог
запуститься.

## Восстановление Windows

Запустите **`Uninstall.cmd`** (или `-Restore`). По порядку скрипт:

1. удаляет пакеты, установленные macOSify;
2. вызывает `Revert`-хук модуля, если он есть (записанный пресет TranslucentTB
   удаляется, ваш собственный конфиг остаётся нетронутым);
3. удаляет ярлык с рабочего стола, если он создавался;
4. возвращает все отслеживаемые значения реестра — от новых к старым, с исходным
   типом (`DWord`, `String`, `Binary`, `MultiString`) — и удаляет те, которых
   раньше не было;
5. удаляет созданные им ключи реестра;
6. возвращает исходные обои с прежним режимом подгонки;
7. удаляет `state.json`.

Повторное восстановление безопасно: второй запуск не находит резервную копию и
ничего не делает. Копия лежит в `%LOCALAPPDATA%\macOSify`
(запасные пути — `%APPDATA%`, `%TEMP%`, `~\.macOSify`).

## Безопасность

* Перед первым изменением запрашивается точка восстановления системы (если не
  указан `-NoRestorePoint` или она отключена — тогда только предупреждение).
* Ошибка одного модуля не останавливает остальные; отчёт по каждому модулю.
* Отказ от повышения прав завершает работу аккуратно, ничего не применяя
  наполовину.
* Пишет только в `HKCU`, `%LOCALAPPDATA%\macOSify` и папку конфигурации
  TranslucentTB. Не правит системные файлы, не отключает Defender, Windows Update
  и службы.
* Отсутствие обоев, WebView2 или сети даёт лишь предупреждение.

## Тесты

В репозитории есть небольшой интерпретатор PowerShell (лексер, парсер, вычислитель)
и поддельный хост — реестр, файловая система, `winget` и Проводник в памяти, — так
что реальные функции `MacOSify.ps1` проверяются на любой машине:

```bash
node tests/run-tests.js
```

Зависимостей нет. Покрыты преобразование цветов, разбор путей реестра, сравнение
версий, каталог модулей, полное применение, устойчивость к ошибкам пакетов и
отсутствию `winget`, круговой тест «применить → восстановить» (точное состояние
реестра, типы значений, обои, пресет, ярлык, `state.json`), проверка обновлений,
локализация (все шесть таблиц, совпадение ключей и плейсхолдеров) и упаковка репозитория.

## Лицензия

GPL-3.0-or-later. См. [LICENSE](LICENSE).

## История изменений

См. [CHANGELOG.md](CHANGELOG.md).

---

# English

macOSify gives Windows 10 and 11 a macOS-style desktop: the Sonoma wallpaper,
dark mode, the macOS blue accent, a centred and transparent taskbar, and a
floating dock with a Spotlight-style launcher. It is a single PowerShell script
with a small WinForms window, it installs only free and open components through
`winget`, and **every change is recorded so you can put Windows back exactly the
way it was**.

* Nothing runs until you press **Apply theme**.
* Before the first registry write, the current wallpaper and the previous value
  of every value about to be touched are saved to
  `%LOCALAPPDATA%\macOSify\state.json`.
* **Restore Windows** replays that file in reverse: packages are uninstalled,
  registry values are written back with their original type, values that did
  not exist are deleted (not zeroed), and the original wallpaper returns.

## Interface languages

macOSify speaks **six languages**: English, Russian, German, Simplified Chinese,
Japanese and Korean.

| Code | Language | File |
|---|---|---|
| `en` | English | `lang\en.txt` |
| `ru` | Русский | `lang\ru.txt` |
| `de` | Deutsch | `lang\de.txt` |
| `zh` | 简体中文 | `lang\zh.txt` |
| `ja` | 日本語 | `lang\ja.txt` |
| `ko` | 한국어 | `lang\ko.txt` |

The language follows the Windows display language (`zh-CN`, `zh-Hans`, `zh-TW`
and `zh-Hant` all map to `zh`), can be cycled with the **EN >** badge in the
window header (EN -> RU -> DE -> ZH -> JA -> KO), and can be forced:

```powershell
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Language de
```

Strings live in `lang\<code>.txt` as `Key=Text`. Adding a language is just adding
a file - no code changes - and any key missing from a translation falls back to
English. Files must be UTF-8 without a BOM.

## Requirements

| | |
|---|---|
| Windows | Windows 10 21H2 or newer, or Windows 11 |
| PowerShell | 5.1 (built in) - PowerShell 7 works too |
| Package manager | [`winget`](https://learn.microsoft.com/windows/package-manager/) / App Installer, for the component installs |
| Rights | Administrator (the launcher asks for elevation itself) |
| Disk | ~5 MB for the script and wallpaper, plus whatever the packages need |

If `winget` is missing, the wallpaper and the registry tweaks still apply and
each package module reports a single, readable failure instead of aborting the
run.

## Installation

1. Download the repository (green **Code** button, *Download ZIP*) and unpack it
   somewhere permanent, for example `C:\Tools\MacOS_Theme`.
2. Double-click **`Launch.cmd`** - the script asks for elevation itself.
3. Pick the modules you want and press **Apply theme**.
4. Sign out, or let the app restart Explorer, for the taskbar changes to show.

Keep `Launch.cmd`, `Uninstall.cmd`, `MacOSify.ps1` and the `assets` and `lang`
folders together: the script finds its files relative to itself.

### Modules

| Id | What it does | Default |
|---|---|---|
| `core` | Sonoma wallpaper (10/0 fill), dark mode, transparency, macOS blue `#0A84FF` accent | on |
| `taskbar` | Centred taskbar, Widgets / Chat / Task View off, search as an icon | on |
| `seelen` | [Seelen UI](https://github.com/eythaann/Seelen-UI) floating dock, top bar and launcher | on |
| `translucenttb` | [TranslucentTB](https://github.com/TranslucentTB/TranslucentTB) with a frosted acrylic preset | on |
| `mica` | [Mica for Everyone](https://github.com/MicaForEveryone/MicaForEveryone) for Mica/Acrylic window backgrounds | on |
| `powertoys` | [Microsoft PowerToys](https://github.com/microsoft/PowerToys) (FancyZones, Run) | off |
| `windhawk` | [Windhawk](https://windhawk.net/) for further shell mods | off |

Packages are installed with `winget install --id <id> --exact --silent`, and
only packages this app installed are uninstalled on restore.

## Command line

```powershell
# the GUI
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1

# apply everything, headless, in Russian
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Apply -Language ru

# apply only two modules
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Apply -Only core,taskbar

# undo the last apply
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Restore

# print the version (no elevation needed)
powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Version
```

| Switch | Effect |
|---|---|
| `-Apply` | Apply without opening the GUI |
| `-Restore` | Undo the last apply and exit |
| `-Only core,taskbar` | Module subset for `-Apply` (defaults to the default set) |
| `-Language en\|ru\|de\|zh\|ja\|ko` | Interface language (defaults to the Windows display language) |
| `-Version` | Print version, project URL and licence, then exit. Never elevates |
| `-KeepOpen` | Wait for Enter before closing (used by the `.cmd` files) |
| `-NoElevate` | Never try to re-launch elevated |
| `-NoRestorePoint` | Skip the System Restore checkpoint (it is optional anyway) |
| `-NoExplorerRestart` | Leave Explorer running at the end |

Exit codes: `0` success, `2` one or more modules failed, `1` the script could
not start.

## Restoring Windows

Run **`Uninstall.cmd`** (or `-Restore`). In order, it:

1. uninstalls the packages macOSify installed,
2. runs each module's `Revert` hook, if it has one (the TranslucentTB preset
   macOSify wrote is removed; a config you already had is left untouched),
3. deletes the desktop shortcut, if one was created,
4. writes every tracked registry value back - newest first, with its original
   type (`DWord`, `String`, `Binary`, `MultiString`) - and deletes the values
   that did not exist before,
5. removes the registry keys it created,
6. puts the original wallpaper back with the fit style it had,
7. deletes `state.json`.

Restoring twice is harmless: the second run finds no backup and does nothing.
The backup lives in `%LOCALAPPDATA%\macOSify` (`%APPDATA%`, `%TEMP%` and
`~\.macOSify` are used as fallbacks on locked-down machines).

## Safety

* A System Restore point is requested before the first change, unless you pass
  `-NoRestorePoint` or System Restore is disabled - both only produce a warning.
* One failing module never stops the others; the app reports per module.
* A declined elevation prompt exits cleanly instead of half-applying anything.
* The app only writes under `HKCU`, plus `%LOCALAPPDATA%\macOSify` and the
  TranslucentTB config folder. It does not edit system files, and it does not
  disable Defender, Windows Update or any service.
* A missing wallpaper asset, a missing WebView2 runtime or no network only
  produce warnings.

## Uninstall completely

1. Run `Uninstall.cmd` to undo the theme.
2. Delete the folder you unpacked the script into.
3. Optionally remove `%LOCALAPPDATA%\macOSify` if you kept no logs.

## Tests

The repository ships a small PowerShell interpreter (lexer, parser, evaluator)
and a fake host - an in-memory registry, file system, `winget` and Explorer - so
the real functions from `MacOSify.ps1` can be exercised on any machine:

```bash
node tests/run-tests.js
```

There are no npm dependencies. A run covers colour conversion, registry path
parsing, version comparison, the module catalogue, a full apply, resilience
against failing packages and missing `winget`, the apply/restore round trip
(exact registry state, value types, wallpaper, preset, shortcut, `state.json`),
the update check, localisation (all six tables, key and placeholder parity) and
the repository's own packaging.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
