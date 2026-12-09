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
* **«Вернуть Windows»** проигрывает этот файл в обратном порядке: удаляются
  только те пакеты и файлы, которые создал macOSify, значения реестра
  возвращаются с исходным типом, а те, которых раньше не было, удаляются (а не
  обнуляются); обои возвращаются с исходного пути.
* Если восстановление не удалось довести до конца, `state.json` **не
  удаляется** — в нём остаётся список того, что ещё нужно откатить, а приложение
  и командная строка честно сообщают о незавершённом восстановлении.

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

### Готовое приложение (`macOSify.exe`)

1. Скачайте **`macOSify-<версия>-win64.zip`** со страницы
   [релизов](https://github.com/JohnBirlich/MacOS_Theme/releases) — надёжнее,
   чем ZIP исходников: в нём уже собранное приложение.
2. Распакуйте архив целиком в постоянное место, например `C:\Tools\MacOSify`.
3. Запустите **`macOSify.exe`**. Права администратора приложение запросит само.
4. Выберите модули в боковом списке и нажмите **«Применить тему»**.

`.exe` — это тот же `MacOSify.ps1`, упакованный [ps2exe](https://github.com/MScholtes/PS2EXE):
одна кодовая база, а не вторая реализация, которая может разойтись с первой.
Приложению нужен встроенный в Windows PowerShell 5.1 — он есть в любой
Windows 10 и 11.

Сборка не публикуется «на глаз». CI перед выкладыванием проверяет, что в exe
лежит именно текущий скрипт, что это GUI-программа (а не консольная), что из неё
извлекается наша иконка, и что приложение **строит окно и закрывает его** —
командой `macOSify.exe -SelfTest`, которая ничего не меняет в системе.

Вместе с `macOSify.exe` должны лежать папки `assets` (иконка и обои) и `lang`
(языки): приложение ищет их рядом с собой.

### Из исходников

1. Скачайте репозиторий (*Code → Download ZIP*) и распакуйте в постоянное
   место, например `C:\Tools\MacOS_Theme`.
2. Двойной щелчок по **`Launch.cmd`** — скрипт сам попросит права администратора.
3. Отметьте нужные модули и нажмите **«Применить тему»**.
4. Выйдите из системы или дайте приложению перезапустить Проводник — изменения
   панели задач появятся после этого.

`Launch.cmd`, `Uninstall.cmd`, `MacOSify.ps1`, папки `assets` и `lang` должны
лежать вместе: пути ищутся относительно скрипта.

### Как выглядит окно

Окно без системной рамки, со скруглёнными углами и светофорами macOS: слева
список модулей с переключателями в стиле macOS, справа — описание выбранного
пункта, карточка параметров, журнал и синяя кнопка **«Применить тему»**. Окно
перетаскивается за заголовок и за пустую часть боковой панели, закрывается
красной точкой, сворачивается жёлтой. Язык переключается ссылкой внизу слева;
выбор модулей при этом сохраняется.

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
| `-NoRestorePoint` | Не трогать точки восстановления (см. примечание ниже) |
| `-NoExplorerRestart` | Не перезапускать Проводник в конце |
| `-Merge` | Применить поверх существующей резервной копии, не теряя исходных значений |

Коды выхода: `0` — успех, `1` — повышение прав отменено или скрипт не смог
запуститься, `2` — часть модулей не применилась **или** восстановление не
завершилось, `3` — применение отклонено, потому что уже есть активная резервная
копия.

Примечание к `-NoRestorePoint`: без этого ключа скрипт перед применением делает
две вещи помимо темы — включает защиту системы на системном диске
(`Enable-ComputerRestore`), если она была выключена, и создаёт точку
восстановления (`Checkpoint-Computer`). `-NoRestorePoint` отключает обе.

## Восстановление Windows

Запустите **`Uninstall.cmd`** (или `-Restore`). По порядку скрипт:

1. удаляет **только те** пакеты, которые установил сам (то, что было у вас
   раньше, не трогается);
2. вызывает `Revert`-хук модуля, если он есть (записанный пресет TranslucentTB
   удаляется, ваш собственный `settings.json` остаётся нетронутым);
3. удаляет ярлык с рабочего стола, **только если он был создан macOSify**;
4. возвращает все отслеживаемые значения реестра — от новых к старым, с исходным
   типом (`DWord`, `String`, `Binary`, `MultiString`) — и удаляет те, которых
   раньше не было; после записи каждое значение перечитывается и сверяется;
5. удаляет созданные им ключи реестра — **только если они пусты**: ключ,
   в который другая программа или вы сами добавили значения и подразделы,
   остаётся на месте, а факт удаления проверяется;
6. возвращает исходные обои: сначала по исходному пути, и только если файла уже
   нет — из копии в папке состояния, с прежним режимом подгонки; если обои были,
   а вернуть их не удалось, это ошибка, а не пометка в журнале;
7. удаляет `state.json` — **только если всё прошло без ошибок**.

Если какой-то шаг не удался (winget занят, значение не записалось, файл занят
другой программой, обои вернуть не удалось), `state.json` остаётся: в нём теперь
записано только то, что осталось откатить. Скрипт сообщает о незавершённом
восстановлении и выходит с кодом `2`. Повторный запуск восстановления доводит
дело до конца.

Активной резервной копией считается любая запись в журнале: значения, ключи,
файлы, **пакеты**, а также сохранённые обои или ярлык. Поэтому повторное
применение запрещено и после `-Only seelen`, который вообще не трогает реестр.
Сам журнал пишется атомарно (`.tmp` → `state.json`, прежняя копия сохраняется до
подтверждения), так что сбой записи не оставляет вас без резервной копии.
Если компьютер выключился ровно в момент замены, основной файл может
отсутствовать или быть нечитаемым — тогда восстановление возьмёт копию
`state.json.old` и вернёт её на место.

Удаление пакетов идемпотентно: «пакет уже отсутствует» считается выполненным
шагом, поэтому повторное восстановление после частичного сбоя не спотыкается о
собственную работу.

Файлы журнала удаляются с проверкой, и очистка останавливается на первой
неудаче: если `state.json.old` заблокирован, основной `state.json` **не
трогается**, восстановление не считается завершённым и выходит с кодом `2`.
Повторный запуск безопасен: каждый шаг отката идемпотентен и проверяется, поэтому
полный журнал можно проиграть ещё раз без последствий.

Копия лежит в `%LOCALAPPDATA%\macOSify` (запасные пути — `%APPDATA%`, `%TEMP%`,
`~\.macOSify`).

## Безопасность

* Перед первым изменением запрашивается точка восстановления системы (если не
  указан `-NoRestorePoint` или она отключена — тогда только предупреждение).
* Повторное применение при активной резервной копии отклоняется: иначе исходные
  значения были бы перезаписаны значениями темы и восстановление стало бы
  бесполезным. Осознанно добавить изменения можно через `-Merge`.
* Ошибка одного модуля не останавливает остальные; отчёт по каждому модулю.
* Отказ от повышения прав завершает работу аккуратно, ничего не применяя
  наполовину.
* Пишет только в `HKCU`, `%LOCALAPPDATA%\macOSify` и папку конфигурации
  TranslucentTB. Не правит системные файлы, не отключает Defender, Windows Update
  и службы.
* Отсутствие обоев, WebView2 или сети даёт лишь предупреждение.

### Что пока не проверено

Проект ещё **не проходил** полный цикл «применить → восстановить» на чистых
Windows 10 и Windows 11 в виртуальных машинах. Проверено другое: набор тестов на
интерпретаторе PowerShell и поддельном хосте (реестр, файлы, `winget` и Проводник
в памяти), смок-тесты на настоящем Windows PowerShell в CI, а также сам разбор и
упаковка скрипта. Это не то же самое, что реальная машина.

Поэтому перед использованием на важной системе: сделайте снимок ВМ или точку
восстановления и запускайте сначала на машине, которую не жалко. Режима
«показать, что будет сделано, ничего не меняя» в программе нет, так что первый
запуск должен быть на копии. Журнал `%LOCALAPPDATA%\macOSify\state.json` — это
единственная запись о том, что именно нужно откатить; его стоит сохранить перед
восстановлением. О любом расхождении с реальной машиной лучше сообщить issue: это
самый ценный вид отчёта.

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
реестра, типы значений, обои, пресет, ярлык, `state.json`), отказ от повторного
применения при активной копии, `-Merge`, восстановление, которое падает на
середине, и оставленный им журнал, полный цикл «применить → отказ → восстановить»
на каждом из шести языков (все семь модулей), сбои самого восстановления —
занятый файл, неудаляемое значение реестра, ключ с чужими данными, не
возвращающиеся обои, — атомарная запись журнала и её аварийные пути, проверка
обновлений, локализация (все шесть таблиц, совпадение ключей и плейсхолдеров) и
упаковка репозитория.

Число, которое печатает набор, — это число выполненных проверок; строкой ниже
указано, сколько блоков `check()` в файле, потому что языковые блоки выполняются
шесть раз.

`tests/smoke.ps1` проверяет вторую половину — файл таким, каким его видит
настоящий Windows PowerShell: он разбирается парсером, лежит в UTF-8 с BOM,
при dot-sourcing определяются все функции, `-Version` возвращает 0, в каждой
языковой таблице есть все ключи из `en.txt`, и каждый `T 'Key'` из скрипта
существует в `en.txt`.

```powershell
powershell -ExecutionPolicy Bypass -File tests\smoke.ps1
```

Оба набора гоняются в CI (`.github/workflows/ci.yml`): Node-набор — на Ubuntu и
Windows с Node 18 и 22, смок-тесты — на Windows PowerShell 5.1 и PowerShell 7.
Тег релиза собирает `macOSify-<версия>.zip` и SHA-256 и прикладывает их к релизу.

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
* **Restore Windows** replays that file in reverse: only the packages and files
  macOSify created are removed, registry values are written back with their
  original type, values that did not exist are deleted (not zeroed), and the
  original wallpaper returns from its own path.
* If the restore cannot be finished, `state.json` is **not** deleted: it keeps
  what is still left to undo, and both the window and the CLI say the restore
  is incomplete instead of claiming success.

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

### The packaged app (`macOSify.exe`)

1. Download **`macOSify-<version>-win64.zip`** from the
   [releases page](https://github.com/JohnBirlich/MacOS_Theme/releases) - it is a
   better download than the source ZIP because the app inside is already built.
2. Unpack the whole archive somewhere permanent, for example
   `C:\Tools\MacOSify`.
3. Run **`macOSify.exe`**. It asks for administrator rights itself.
4. Tick modules in the sidebar and press **Apply theme**.

The `.exe` is the same `MacOSify.ps1`, packaged with
[ps2exe](https://github.com/MScholtes/PS2EXE): one code base, not a second
implementation that can drift from the tested one. It needs the Windows
PowerShell 5.1 that ships with Windows 10 and 11.

Nothing is published on trust. Before uploading, CI checks that the exe contains
the current script, that it is a GUI program rather than a console one, that our
icon is in it, and that the app **builds a window and closes it** - with
`macOSify.exe -SelfTest`, which changes nothing on the machine.

Keep the `assets` folder (icon and wallpaper) and the `lang` folder next to
`macOSify.exe`: the app looks for them beside itself.

### From source

1. Download the repository (green **Code** button, *Download ZIP*) and unpack it
   somewhere permanent, for example `C:\Tools\MacOS_Theme`.
2. Double-click **`Launch.cmd`** - the script asks for elevation itself.
3. Pick the modules you want and press **Apply theme**.
4. Sign out, or let the app restart Explorer, for the taskbar changes to show.

Keep `Launch.cmd`, `Uninstall.cmd`, `MacOSify.ps1` and the `assets` and `lang`
folders together: the script finds its files relative to itself.

### What the window looks like

A frameless window with rounded corners and macOS traffic lights: module list
with macOS switches on the left, a description of the selected item, a settings
card, the log and a blue **Apply theme** pill on the right. Drag it by the
heading or the empty part of the sidebar; the red dot closes it, the yellow one
minimises it. The language link sits at the bottom left and keeps your selection
when it rebuilds the window.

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
| `-NoRestorePoint` | Touch neither System Restore nor the checkpoint (see below) |
| `-NoExplorerRestart` | Leave Explorer running at the end |
| `-Merge` | Apply on top of an existing backup without losing the originals |

Exit codes: `0` success, `1` elevation was refused or the script could not
start, `2` one or more modules failed **or** the restore did not finish, `3` the
apply was refused because a backup is already active.

Note on `-NoRestorePoint`: without it the apply does two things beyond the
theme - it turns System Restore on for the system drive
(`Enable-ComputerRestore`) when it was off, and creates one checkpoint
(`Checkpoint-Computer`). `-NoRestorePoint` skips both.

## Restoring Windows

Run **`Uninstall.cmd`** (or `-Restore`). In order, it:

1. uninstalls **only the packages this app installed** (anything you already had
   is left alone),
2. runs each module's `Revert` hook, if it has one (the TranslucentTB preset
   macOSify wrote is removed; a `settings.json` you already had is left
   untouched),
3. deletes the desktop shortcut **only if macOSify created it**,
4. writes every tracked registry value back - newest first, with its original
   type (`DWord`, `String`, `Binary`, `MultiString`) - deletes the values that
   did not exist before, and re-reads each one to verify the write,
5. removes the registry keys it created - **only while they are still empty**: a
   key that has gained values or subkeys since (another program, or you) is left
   in place, and the removal is verified before it is counted,
6. puts the original wallpaper back: from the original path first, and only from
   the copy in the state folder when that file is gone, with its old fit style -
   and fails loudly if a wallpaper existed but could not be restored,
7. deletes `state.json` - **only when every step finished without an error**.

If a step fails (winget is busy, a value refuses to be written, a file is locked
by another program, the wallpaper cannot be put back) `state.json` stays,
rewritten to hold just what is still left to undo. The app reports an incomplete
restore and exits with `2`; running the restore again finishes the job.
Restoring twice is harmless: the second run finds no backup and does nothing.

Any entry counts as an active journal: values, keys, files, **packages**, and a
recorded wallpaper or desktop shortcut. That is why a second apply is refused
even after `-Only seelen`, which touches no registry value at all. The journal
itself is written atomically (`.tmp` → `state.json`, the previous copy kept until
the new one is confirmed), so a failed write never leaves you without a backup.
If the machine dies in that instant, the main file can be missing or unreadable -
the restore then takes the `state.json.old` copy and puts it back in place.

Package removal is idempotent: "this package is not installed any more" counts as
a finished step, so repeating a restore after a partial failure does not trip
over its own earlier work.

Journal files are deleted with verification, and the cleanup stops at the first
failure: if `state.json.old` is locked, the main `state.json` is **not** touched,
the restore is not reported as complete and exits `2`. Running it again is safe:
every rollback step is idempotent and verified, so a complete journal can simply
be replayed.

The backup lives in `%LOCALAPPDATA%\macOSify` (`%APPDATA%`, `%TEMP%` and
`~\.macOSify` are used as fallbacks on locked-down machines).

## Safety

* A System Restore point is requested before the first change, unless you pass
  `-NoRestorePoint` or System Restore is disabled - both only produce a warning.
* Applying again while a backup is active is refused, because the second run
  would record the theme's own values as "the originals" and make the restore
  useless. Use `-Merge` to add changes on purpose.
* One failing module never stops the others; the app reports per module.
* A declined elevation prompt exits cleanly instead of half-applying anything.
* The app only writes under `HKCU`, plus `%LOCALAPPDATA%\macOSify` and the
  TranslucentTB config folder. It does not edit system files, and it does not
  disable Defender, Windows Update or any service.
* A missing wallpaper asset, a missing WebView2 runtime or no network only
  produce warnings.

### What has not been tested yet

The project has **not** been through a full apply/rollback cycle on clean Windows
10 and Windows 11 virtual machines. What has been tested: the interpreter suite
against a fake host (in-memory registry, file system, `winget` and Explorer), the
smoke checks on real Windows PowerShell in CI, and the script's own parsing and
packaging. That is not the same thing as a real machine.

So before using it on a system you care about: take a VM snapshot or a restore
point, and try it on a machine you can afford to lose first - there is no
"show me what you would change" mode, so the first run belongs on a copy. Keep
`%LOCALAPPDATA%\macOSify\state.json`: that file is the only record of what the
restore has to undo. If a real machine behaves differently, an issue is the
most valuable report you can file.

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
the refusal to re-apply over a live backup, `-Merge`, a restore that fails
halfway and the journal it leaves behind, a full apply/guard/restore cycle with
all seven modules in each of the six languages, the restore's own failures
(a locked file, a registry key that refuses to go, a key that gained foreign
data, a wallpaper that cannot come back), the atomic journal write and both of
its failure paths, the update check, localisation (all six tables, key and
placeholder parity) and the repository's own packaging.

The number the suite prints is the number of checks it executed; the line under
it tells you how many `check()` blocks the file has, because the per-language
ones run six times.

`tests/smoke.ps1` covers the other half - the file as real Windows PowerShell
sees it: it parses, it is UTF-8 with BOM, dot-sourcing defines every function,
`-Version` exits 0, every language table has the keys `en.txt` has, and every
`T 'Key'` in the script exists in `en.txt`.

```powershell
powershell -ExecutionPolicy Bypass -File tests\smoke.ps1
```

Both suites run in CI (`.github/workflows/ci.yml`): the Node suite on Ubuntu and
Windows with Node 18 and 22, and the smoke checks on Windows PowerShell 5.1 and
PowerShell 7. Tagging a release builds `macOSify-<version>.zip` plus a SHA-256
sum and attaches them to the release.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
