extends Control
## Tela de AMIGOS (mesmo visual do perfil): abas AMIGOS, PEDIDOS e ADICIONAR.
## Sinal: closed (botão X).

signal closed

const GameSettings = preload("res://scripts/game_settings.gd")
const Skins = preload("res://scripts/skins.gd")
const Data = preload("res://scripts/friends_data.gd")
const TapButton = preload("res://scripts/tap_button.gd")
const ProfilePanel = preload("res://scripts/profile_panel.gd")
const FONT = preload("res://assets/fonts/Montserrat-ExtraBoldItalic.ttf")

const BOX := Vector2(860.0, 540.0)
const BORDER := Color("0e2f66")
## Cor do banner do painel de AMIGOS: fixa em azul. Não segue a cor que o jogador escolhe no perfil.
const BANNER := Color("2f8fe0")
const TILE := Color(0.04, 0.11, 0.27, 0.88)
const TITLE_BLUE := Color("8fb6ec")
const ROW := Vector2(780.0, 62.0)
const PER_PAGE := 4

var _body: Control = null
var _tab := 0                  ## 0 = amigos, 1 = pedidos, 2 = adicionar
var _page := 0
var _query := ""
var _results: Array = []
var _searched := false
var _edit: LineEdit = null
var _profile: Control = null
var _box: Control = null
var _notice := ""             ## aviso do servidor (PEDIDO ENVIADO, JOGADOR NÃO ENCONTRADO...)
var _notice_ok := true
var _waiting := false         ## esperando a resposta de uma busca
var _note: Label = null


func _ready() -> void:
	resized.connect(_place_box)
	Online.friends_changed.connect(_on_friends_changed)
	Online.friend_results_received.connect(_on_results)
	Online.social_notice.connect(_on_notice)
	Online.state_changed.connect(func(_s: int) -> void: _refresh_if_open())


func open() -> void:
	_tab = 0
	_page = 0
	_query = ""
	_results = []
	_searched = false
	_notice = ""
	_waiting = false
	if _profile != null:
		_profile.hide()
	_ensure_connected()
	show()
	Cloud.watch_social(self)   # atualiza já e consulta a cada 3 s enquanto o painel estiver aberto
	_build()


## Amigos moram no servidor: abre a conexão se ainda não estiver aberta e pede a lista.
func _ensure_connected() -> bool:
	if Online.social_ready():
		return true
	if Online.state == Online.State.OFFLINE:
		Online.connect_to_server()
	return false


func _refresh_if_open() -> void:
	if visible and _body != null and _profile != null and not _profile.visible and _tab != 2:
		_build()
	elif visible and _tab == 2 and _body != null and (_profile == null or not _profile.visible):
		_update_note()


func _on_friends_changed() -> void:
	_refresh_if_open()


func _on_results(players: Array) -> void:
	_waiting = false
	_results = players.duplicate()
	var me := _me()
	var q := _query.trim_prefix("#").to_lower()
	if q.length() >= 2 and (str(me["id"]) == q or str(me["name"]).to_lower().contains(q)):
		_results.push_front(me)   # você mesmo aparece como "VOCÊ" (o servidor não devolve o próprio jogador)
	_searched = true
	if visible and _tab == 2:
		_build()


func _on_notice(text: String, ok: bool) -> void:
	_notice = text
	_notice_ok = ok
	if visible and (_profile == null or not _profile.visible):
		_build()


func back() -> void:
	if _profile != null and _profile.visible:
		_profile.call("back")
	else:
		closed.emit()


## Abre o perfil de um jogador por cima da lista (a lista volta quando o perfil fecha).
func _view_profile(p: Dictionary) -> void:
	if _profile == null:
		_profile = ProfilePanel.new()
		_profile.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_profile.set_anchors_preset(Control.PRESET_FULL_RECT)
		_profile.connect("closed", _close_profile)
		add_child(_profile)
	_body.hide()
	_profile.call("view", p)


func _close_profile() -> void:
	_profile.hide()
	_body.show()


func _me() -> Dictionary:
	var info: Dictionary = ProfilePanel.level_info(GameSettings.get_stats())
	return {"me": true, "id": GameSettings.get_profile_id(), "name": GameSettings.get_nickname(),
		"level": info["level"], "skin_dict": Skins.get_skin()}


func _build() -> void:
	if _body != null:
		_body.hide()
		_body.queue_free()
	_body = Control.new()
	_body.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_body.set_anchors_preset(Control.PRESET_FULL_RECT)
	add_child(_body)
	var banner := BANNER
	var dim := ColorRect.new()
	dim.color = Color(0.0, 0.0, 0.0, 0.62)
	dim.set_anchors_preset(Control.PRESET_FULL_RECT)
	dim.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_body.add_child(dim)
	var o := Vector2(floorf((size.x - BOX.x) * 0.5), floorf((size.y - BOX.y) * 0.5) + 28.0)
	var bottom := Color.from_hsv(banner.h, minf(banner.s + 0.1, 1.0), banner.v * 0.62)
	var box := _panel(_body, Rect2(o, BOX), bottom, 22, BORDER, 3)
	_box = box
	var top := _panel(box, Rect2(0.0, 0.0, BOX.x, 132.0), banner, 0, Color(0, 0, 0, 0), 0)
	var sb := top.get_theme_stylebox("panel") as StyleBoxFlat
	sb.corner_radius_top_left = 22
	sb.corner_radius_top_right = 22
	_label(box, "AMIGOS", Rect2(0.0, 10.0, BOX.x, 46.0), 34, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)

	var close := _button(box, Rect2(BOX.x - 40.0, -26.0, 58.0, 50.0), Color(0.36, 0.4, 0.5))
	close.connect("pressed", func() -> void: closed.emit())
	var x := Control.new()
	x.set_anchors_preset(Control.PRESET_FULL_RECT)
	x.mouse_filter = Control.MOUSE_FILTER_IGNORE
	x.draw.connect(func() -> void:
		x.draw_line(Vector2(17.0, 14.0), Vector2(41.0, 36.0), Color.WHITE, 7.0)
		x.draw_line(Vector2(41.0, 14.0), Vector2(17.0, 36.0), Color.WHITE, 7.0))
	close.add_child(x)

	var requests := Data.request_count()
	var names := ["AMIGOS", "PEDIDOS" if requests == 0 else "PEDIDOS (%d)" % requests, "ADICIONAR"]
	for i in 3:
		var tab := _button(box, Rect2(40.0 + i * 260.0, 72.0, 250.0, 44.0), Color("3a6fb0") if i == _tab else Color(0.04, 0.11, 0.27, 0.7))
		tab.connect("pressed", _set_tab.bind(i))
		_label(tab, names[i], Rect2(Vector2.ZERO, Vector2(250.0, 44.0)), 22, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
	match _tab:
		0: _build_list(box, Data.list_friends(), "Você ainda não tem amigos.\nUse a aba ADICIONAR.", "friend")
		1: _build_list(box, Data.list_requests(), "Nenhum pedido de amizade.", "request")
		2: _build_add(box)
	_note = _label(box, "", Rect2(20.0, 506.0, BOX.x - 40.0, 30.0), 18, Color("ffd23f"), HORIZONTAL_ALIGNMENT_CENTER)
	_update_note()


## Linha de baixo: estado da conexão ou o último aviso do servidor.
func _update_note() -> void:
	if _note == null or not is_instance_valid(_note):
		return
	if not Online.social_ready():
		_note.text = "CONECTANDO AO SERVIDOR..." if Online.state == Online.State.CONNECTING else "SEM CONEXÃO COM O SERVIDOR"
		_note.add_theme_color_override("font_color", Color("ffd23f"))
	elif not _notice.is_empty():
		_note.text = _notice
		_note.add_theme_color_override("font_color", Color("4cd964") if _notice_ok else Color("ff7a6b"))
	else:
		_note.text = ""


## Mantém a janela no meio da tela em qualquer tamanho. Só move (não refaz), para não fechar o teclado da busca.
func _place_box() -> void:
	if _box != null and is_instance_valid(_box):
		_box.position = Vector2(floorf((size.x - BOX.x) * 0.5), floorf((size.y - BOX.y) * 0.5) + 28.0)


func _set_tab(i: int) -> void:
	_tab = i
	_page = 0
	_build()


func _build_list(box: Control, players: Array, empty_text: String, kind: String) -> void:
	if players.is_empty():
		_label(box, empty_text, Rect2(0.0, 150.0, BOX.x, 330.0), 26, TITLE_BLUE, HORIZONTAL_ALIGNMENT_CENTER)
		return
	var pages := ceili(players.size() / float(PER_PAGE))
	_page = clampi(_page, 0, pages - 1)
	for i in PER_PAGE:
		var n := _page * PER_PAGE + i
		if n >= players.size():
			break
		_row(box, Vector2(40.0, 148.0 + i * 70.0), players[n], kind)
	if pages > 1:
		var prev := _button(box, Rect2(BOX.x * 0.5 - 130.0, 456.0, 70.0, 50.0), Color("3a6fb0"))
		prev.connect("pressed", _turn.bind(-1))
		_label(prev, "<", Rect2(Vector2.ZERO, Vector2(70.0, 50.0)), 30, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
		var nxt := _button(box, Rect2(BOX.x * 0.5 + 60.0, 456.0, 70.0, 50.0), Color("3a6fb0"))
		nxt.connect("pressed", _turn.bind(1))
		_label(nxt, ">", Rect2(Vector2.ZERO, Vector2(70.0, 50.0)), 30, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
		_label(box, "%d / %d" % [_page + 1, pages], Rect2(BOX.x * 0.5 - 50.0, 456.0, 100.0, 50.0), 22, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)


func _turn(step: int) -> void:
	_page += step
	_build()


## Uma linha: avatar, nome, ID e nível, e à direita os botões de cada aba.
func _row(box: Control, at: Vector2, p: Dictionary, kind: String) -> void:
	var row := _panel(box, Rect2(at, ROW), TILE, 10, Color(1, 1, 1, 0.06), 1)
	var skin := Data.skin_of(p)
	var ring := _panel(row, Rect2(10.0, 7.0, 48.0, 48.0), Color("0b1424"), 24, Color("39a0ff"), 3)
	var t := TextureRect.new()
	t.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	t.texture = Skins.disc_texture(skin, 96)
	t.position = Vector2(5.0, 5.0)
	t.size = Vector2(38.0, 38.0)
	t.mouse_filter = Control.MOUSE_FILTER_IGNORE
	ring.add_child(t)
	# selo de verificado no canto do avatar (vermelho = dono, azul = verificado); sem selo não aparece nada
	var vb := VerifiedBadge.make(str(p.get("verified", "")), 20.0)
	if vb != null:
		vb.position = Vector2(42.0, 39.0)
		row.add_child(vb)
	# nome + bandeira da região do clube; embaixo o nome do clube (sem ID e sem nível)
	var pname := str(p["name"])
	_label(row, pname, Rect2(72.0, 4.0, 330.0, 32.0), 26, Color.WHITE, HORIZONTAL_ALIGNMENT_LEFT)
	var club: Dictionary = p.get("club", {}) if p.get("club", {}) is Dictionary else {}
	if not club.is_empty():
		var nw := minf(FONT.get_string_size(pname, HORIZONTAL_ALIGNMENT_LEFT, -1, 26).x, 300.0)
		var flag := TextureRect.new()
		flag.texture = Flags.texture(str(club.get("region", Flags.DEFAULT)))
		flag.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
		flag.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
		flag.position = Vector2(72.0 + nw + 10.0, 10.0)
		flag.size = Vector2(28.0, 20.0)
		flag.mouse_filter = Control.MOUSE_FILTER_IGNORE
		row.add_child(flag)
		var cname := str(club.get("name", "")) if str(club.get("name", "")) != "" else str(club.get("tag", ""))
		_label(row, cname, Rect2(72.0, 34.0, 330.0, 24.0), 18, Color("2f9bff"), HORIZONTAL_ALIGNMENT_LEFT)
	var id := str(p["id"])
	var open_btn := _button(row, Rect2(0.0, 0.0, ROW.x - 270.0, ROW.y), Color(0, 0, 0, 0))
	open_btn.set("draw_background", false)
	open_btn.connect("pressed", _view_profile.bind(p))
	if kind == "request":
		var yes := _button(row, Rect2(ROW.x - 250.0, 8.0, 118.0, 46.0), Color("2fb86a"))
		yes.connect("pressed", _answer.bind(id, true))
		_label(yes, "ACEITAR", Rect2(Vector2.ZERO, Vector2(118.0, 46.0)), 18, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
		var no := _button(row, Rect2(ROW.x - 122.0, 8.0, 112.0, 46.0), Color("d94a3d"))
		no.connect("pressed", _answer.bind(id, false))
		_label(no, "RECUSAR", Rect2(Vector2.ZERO, Vector2(112.0, 46.0)), 18, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
	elif kind == "friend":
		var on: bool = bool(p.get("online", false))
		_label(row, "ONLINE" if on else "OFFLINE", Rect2(ROW.x - 160.0, 8.0, 150.0, 46.0), 18, Color("4cd964") if on else Color(1, 1, 1, 0.45), HORIZONTAL_ALIGNMENT_RIGHT)
	else:
		_add_status(row, id)


## Botão ADICIONAR ou o estado atual (já é amigo, pedido enviado, te enviou um pedido).
func _add_status(row: Control, id: String) -> void:
	if id == GameSettings.get_profile_id():
		_label(row, "VOCÊ", Rect2(ROW.x - 250.0, 8.0, 240.0, 46.0), 20, Color("4cd964"), HORIZONTAL_ALIGNMENT_RIGHT)
		return
	var st := Data.status(id)
	if st == "none":
		var b := _button(row, Rect2(ROW.x - 190.0, 8.0, 180.0, 46.0), Color("2fb86a"))
		b.connect("pressed", _send.bind(id))
		_label(b, "ADICIONAR", Rect2(Vector2.ZERO, Vector2(180.0, 46.0)), 20, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
		return
	var text := {"friend": "JÁ É AMIGO", "sent": "PEDIDO ENVIADO", "incoming": "VEJA EM PEDIDOS"}[st] as String
	_label(row, text, Rect2(ROW.x - 250.0, 8.0, 240.0, 46.0), 18, Color("ffd23f"), HORIZONTAL_ALIGNMENT_RIGHT)


func _answer(id: String, yes: bool) -> void:
	_notice = ""
	if yes:
		Data.accept(id)
	else:
		Data.decline(id)
	# a lista se atualiza sozinha quando o servidor responde (friends_changed)


func _send(id: String) -> void:
	_notice = ""
	if not Data.send_request(id):
		_notice = "SEM CONEXÃO COM O SERVIDOR"
		_notice_ok = false
		_ensure_connected()
	_build()


func _build_add(box: Control) -> void:
	_label(box, "Procure pelo NICK ou pelo ID do jogador", Rect2(40.0, 140.0, 780.0, 28.0), 20, TITLE_BLUE, HORIZONTAL_ALIGNMENT_LEFT)
	_label(box, "Seu ID: #" + GameSettings.get_profile_id(), Rect2(500.0, 140.0, 320.0, 28.0), 20, Color.WHITE, HORIZONTAL_ALIGNMENT_RIGHT)
	var field := _panel(box, Rect2(40.0, 176.0, 560.0, 56.0), Color("0f2447"), 10, Color(1, 1, 1, 0.25), 2)
	_edit = LineEdit.new()
	_edit.position = Vector2(8.0, 4.0)
	_edit.size = Vector2(544.0, 48.0)
	_edit.text = _query
	_edit.placeholder_text = "nick ou ID"
	_edit.max_length = 16
	_edit.flat = true
	_edit.add_theme_font_override("font", FONT)
	_edit.add_theme_font_size_override("font_size", 26)
	_edit.text_submitted.connect(_search)
	field.add_child(_edit)
	var go := _button(box, Rect2(620.0, 176.0, 200.0, 56.0), Color("2f8fe0"))
	go.connect("pressed", func() -> void: _search(_edit.text))
	_label(go, "BUSCAR", Rect2(Vector2.ZERO, Vector2(200.0, 56.0)), 24, Color.WHITE, HORIZONTAL_ALIGNMENT_CENTER)
	var tap := _button(box, Rect2(40.0, 176.0, 560.0, 56.0), Color(0, 0, 0, 0))
	tap.set("draw_background", false)
	tap.connect("pressed", _focus_edit)
	if _waiting:
		_label(box, "Buscando...", Rect2(0.0, 260.0, BOX.x, 120.0), 26, TITLE_BLUE, HORIZONTAL_ALIGNMENT_CENTER)
	elif _searched and _results.is_empty():
		_label(box, "Nenhum jogador encontrado.\nO outro jogador precisa já ter aberto o jogo online.", Rect2(0.0, 260.0, BOX.x, 120.0), 22, TITLE_BLUE, HORIZONTAL_ALIGNMENT_CENTER)
	for i in mini(_results.size(), 3):
		_row(box, Vector2(40.0, 252.0 + i * 70.0), _results[i], "search")


func _focus_edit() -> void:
	if _edit == null:
		return
	_edit.grab_focus()
	_edit.set_caret_column(_edit.text.length())
	if _edit.has_method("edit"):
		_edit.call("edit")
	if DisplayServer.has_feature(DisplayServer.FEATURE_VIRTUAL_KEYBOARD):
		DisplayServer.virtual_keyboard_show(_edit.text, Rect2(), DisplayServer.KEYBOARD_TYPE_DEFAULT, 16)


func _search(text: String) -> void:
	_query = text.strip_edges()
	_notice = ""
	if DisplayServer.has_feature(DisplayServer.FEATURE_VIRTUAL_KEYBOARD):
		DisplayServer.virtual_keyboard_hide()
	if _query.trim_prefix("#").length() < 2:
		_notice = "DIGITE PELO MENOS 2 LETRAS"
		_notice_ok = false
		_build()
		return
	if not Data.search(_query):
		_notice = "SEM CONEXÃO COM O SERVIDOR"
		_notice_ok = false
		_ensure_connected()
		_build()
		return
	_waiting = true
	_searched = false
	_results = []
	_build()


# ---------- peças (mesmas do perfil) ----------
func _panel(parent: Control, rect: Rect2, color: Color, radius: int, border: Color, border_w: int) -> Panel:
	var p := Panel.new()
	p.position = rect.position
	p.size = rect.size
	p.mouse_filter = Control.MOUSE_FILTER_IGNORE
	var sb := StyleBoxFlat.new()
	sb.bg_color = color
	sb.set_corner_radius_all(radius)
	sb.set_border_width_all(border_w)
	sb.border_color = border
	p.add_theme_stylebox_override("panel", sb)
	parent.add_child(p)
	return p


func _label(parent: Control, text: String, rect: Rect2, font_size: int, color: Color, align: int) -> Label:
	var l := Label.new()
	l.text = text
	l.position = rect.position
	l.size = rect.size
	l.horizontal_alignment = align as HorizontalAlignment
	l.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	l.mouse_filter = Control.MOUSE_FILTER_IGNORE
	l.add_theme_font_override("font", FONT)
	l.add_theme_font_size_override("font_size", font_size)
	l.add_theme_color_override("font_color", color)
	parent.add_child(l)
	return l


func _button(parent: Control, rect: Rect2, color: Color) -> Control:
	var b: Control = TapButton.new()
	b.position = rect.position
	b.size = rect.size
	b.set("fill_color", color)
	b.set("pressed_color", color.lightened(0.2))
	parent.add_child(b)
	return b
