extends Control
## Chat do menu: canais BRASIL, GLOBAL e CLUBE (abas na lateral esquerda, seta de voltar no alto).
## Cada mensagem mostra [TAG do clube], nome, selo de verificado e a bandeira do jogador.
## Usa uma conexão própria sempre no mesmo servidor, para todo mundo se enxergar mesmo escolhendo
## servidores de sala diferentes. O servidor confere o login (token) e é ele quem diz se tem selo / clube.

signal closed

const GameSettings = preload("res://scripts/game_settings.gd")
const FONT = preload("res://assets/fonts/Montserrat-ExtraBoldItalic.ttf")
const KEEP := 40
## Servidor do chat (id em Online.SERVERS): "us" = Render (hoje é o único em que o chat funciona), "br" = Fly (Brasil).
## O chat é UM só para todo mundo, por isso não depende do servidor de salas que o jogador escolheu.
## Quando o Fly estiver arrumado, troque para "br".
const CHAT_SERVER_ID := "us"

## Cores (mude aqui para trocar o visual)
const BLUE := Color("0a63ff")        ## fundo da área das mensagens
const DARK := Color("0036b3")        ## coluna das abas
const NAVY := Color("00237a")        ## aba selecionada, botão de voltar, botão de enviar
const NAME_COLOR := Color("0a2a8a")  ## nome de quem escreveu
const MINE_COLOR := Color("ffe066")  ## seu próprio nome

## [código do canal no servidor, texto da aba]
const CHANNELS := [["br", "BRASIL"], ["global", "GLOBAL"], ["club", "CLUBE"]]
## idioma do jogo -> código da bandeira (Flags.REGIONS)
const LANG_REGION := {"pt": "br", "en": "us", "es": "es"}

var _ws: WebSocketPeer = null
var _ready_chat := false
var _joined_hello := false
var _wait := 0.0
var _channel := "br"
var _history := {"br": [], "global": [], "club": []}
var _list: VBoxContainer
var _scroll: ScrollContainer
var _edit: LineEdit
var _status: Label
var _tabs := {}
var _ping_t := 0.0


func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	var dim := ColorRect.new()
	dim.color = Color(0, 0, 0, 0.6)
	dim.set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(dim)

	var panel := PanelContainer.new()
	panel.anchor_left = 0.2
	panel.anchor_right = 0.8
	panel.anchor_top = 0.05
	panel.anchor_bottom = 0.93
	panel.add_theme_stylebox_override("panel", _box(BLUE, 28))
	add_child(panel)
	var root := HBoxContainer.new()
	root.add_theme_constant_override("separation", 0)
	panel.add_child(root)

	# ---- coluna esquerda: voltar + abas ----
	var side := PanelContainer.new()
	side.custom_minimum_size.x = 170
	side.add_theme_stylebox_override("panel", _box(DARK, 28, true))
	root.add_child(side)
	var side_col := VBoxContainer.new()
	side_col.add_theme_constant_override("separation", 6)
	side.add_child(side_col)
	var back := _flat_button(NAVY, Vector2(0, 76), 0)
	back.pressed.connect(func() -> void: closed.emit())
	_draw_on(back, func(c: Control) -> void:
		var w := c.size.x
		var h := c.size.y
		c.draw_colored_polygon(PackedVector2Array([Vector2(w * 0.58, h * 0.22), Vector2(w * 0.58, h * 0.78), Vector2(w * 0.3, h * 0.5)]), Color.WHITE))
	side_col.add_child(back)
	for ch in CHANNELS:
		var key: String = ch[0]
		var tab := _flat_button(DARK, Vector2(0, 84), 0)
		tab.text = ch[1]
		tab.add_theme_font_override("font", FONT)
		tab.add_theme_font_size_override("font_size", 28)
		tab.pressed.connect(_select.bind(key))
		side_col.add_child(tab)
		_tabs[key] = tab

	# ---- coluna direita: mensagens + campo de texto ----
	var main := VBoxContainer.new()
	main.size_flags_horizontal = SIZE_EXPAND_FILL
	main.add_theme_constant_override("separation", 6)
	root.add_child(main)
	var margin := MarginContainer.new()
	margin.size_flags_vertical = SIZE_EXPAND_FILL
	margin.add_theme_constant_override("margin_left", 20)
	margin.add_theme_constant_override("margin_right", 16)
	margin.add_theme_constant_override("margin_top", 8)
	margin.add_theme_constant_override("margin_bottom", 4)
	main.add_child(margin)
	var inner := VBoxContainer.new()
	margin.add_child(inner)
	_status = _label("", 18, Color(1, 1, 1, 0.8))
	_status.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	_status.custom_minimum_size.y = 24
	inner.add_child(_status)
	_scroll = ScrollContainer.new()
	_scroll.size_flags_vertical = SIZE_EXPAND_FILL
	_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	inner.add_child(_scroll)
	_list = VBoxContainer.new()
	_list.size_flags_horizontal = SIZE_EXPAND_FILL
	_list.add_theme_constant_override("separation", 12)
	_scroll.add_child(_list)

	var bar_margin := MarginContainer.new()
	bar_margin.add_theme_constant_override("margin_left", 16)
	bar_margin.add_theme_constant_override("margin_right", 16)
	bar_margin.add_theme_constant_override("margin_bottom", 14)
	main.add_child(bar_margin)
	var bar := HBoxContainer.new()
	bar.add_theme_constant_override("separation", 8)
	bar_margin.add_child(bar)
	_edit = LineEdit.new()
	_edit.placeholder_text = "Escreva algo..."
	_edit.max_length = 120
	_edit.size_flags_horizontal = SIZE_EXPAND_FILL
	_edit.custom_minimum_size.y = 62
	_edit.add_theme_font_override("font", FONT)
	_edit.add_theme_font_size_override("font_size", 26)
	_edit.add_theme_color_override("font_color", Color("1a1a2e"))
	_edit.add_theme_color_override("font_placeholder_color", Color(0, 0, 0, 0.35))
	var field := _box(Color.WHITE, 16)
	field.content_margin_left = 18
	for st in ["normal", "focus", "read_only"]:
		_edit.add_theme_stylebox_override(st, field)
	_edit.text_submitted.connect(func(_t: String) -> void: _send())
	bar.add_child(_edit)
	var send := _flat_button(NAVY, Vector2(96, 62), 14)
	send.pressed.connect(_send)
	_draw_on(send, func(c: Control) -> void:   # aviãozinho de papel
		var w := c.size.x
		var h := c.size.y
		var pts := PackedVector2Array([Vector2(w * 0.24, h * 0.52), Vector2(w * 0.78, h * 0.26), Vector2(w * 0.58, h * 0.76), Vector2(w * 0.48, h * 0.56)])
		c.draw_polyline(PackedVector2Array([pts[0], pts[1], pts[2], pts[0]]), Color.WHITE, 3.0, true)
		c.draw_line(pts[1], pts[3], Color.WHITE, 3.0, true))
	bar.add_child(send)
	hide()
	set_process(false)


# ---------- peças ----------
func _box(color: Color, radius: int, left_only := false) -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = color
	sb.corner_radius_top_left = radius
	sb.corner_radius_bottom_left = radius
	sb.corner_radius_top_right = 0 if left_only else radius
	sb.corner_radius_bottom_right = 0 if left_only else radius
	return sb


func _label(text: String, size: int, color: Color) -> Label:
	var l := Label.new()
	l.text = text
	l.add_theme_font_override("font", FONT)
	l.add_theme_font_size_override("font_size", size)
	l.add_theme_color_override("font_color", color)
	return l


## Botão liso (sem borda).
func _flat_button(color: Color, min_size: Vector2, radius: int) -> Button:
	var b := Button.new()
	b.custom_minimum_size = min_size
	b.focus_mode = Control.FOCUS_NONE
	b.add_theme_color_override("font_color", Color.WHITE)
	b.add_theme_color_override("font_hover_color", Color.WHITE)
	b.add_theme_color_override("font_pressed_color", Color.WHITE)
	_style_button(b, color, radius)
	return b


func _style_button(b: Button, color: Color, radius: int) -> void:
	for st in ["normal", "hover", "pressed", "focus"]:
		b.add_theme_stylebox_override(st, _box(color, radius))


## Desenha um ícone por cima do botão (a seta e o aviãozinho são desenhados por código, sem imagem).
func _draw_on(b: Control, painter: Callable) -> void:
	var c := Control.new()
	c.set_anchors_preset(Control.PRESET_FULL_RECT)
	c.mouse_filter = Control.MOUSE_FILTER_IGNORE
	c.draw.connect(func() -> void: painter.call(c))
	c.resized.connect(c.queue_redraw)
	b.add_child(c)


# ---------- abrir / fechar ----------
func open() -> void:
	show()
	# o projeto desliga "toque vira clique"; liga só enquanto o chat está aberto
	Input.emulate_mouse_from_touch = true
	_ws = WebSocketPeer.new()
	_ws.connect_to_url(_chat_url())
	_ready_chat = false
	_joined_hello = false
	_wait = 0.0
	_ping_t = 0.0
	_history = {"br": [], "global": [], "club": []}
	_select(_channel)
	set_process(true)
	_edit.call_deferred("grab_focus")   # PC: já dá para digitar; celular: já abre o teclado


func close() -> void:
	hide()
	set_process(false)
	_edit.release_focus()
	DisplayServer.virtual_keyboard_hide()
	Input.emulate_mouse_from_touch = false
	if _ws != null:
		_ws.close()
		_ws = null


func _exit_tree() -> void:
	if visible:
		close()


# ---------- rede ----------
func _chat_url() -> String:
	for sv in Online.SERVERS:
		if str(sv["id"]) == CHAT_SERVER_ID:
			return str(sv["url"])
	return str(Online.SERVERS[0]["url"])


func _my_region() -> String:
	return str(LANG_REGION.get(Loc.lang, "br"))


func _has_club() -> bool:
	var c: Variant = Cloud.me_extra.get("club", null)
	return c is Dictionary and str((c as Dictionary).get("name", "")) != ""


func _process(delta: float) -> void:
	if _ws == null:
		return
	_ws.poll()
	_wait += delta
	var state := _ws.get_ready_state()
	if state == WebSocketPeer.STATE_CLOSED:
		_status.text = "SEM CONEXÃO. FECHE E ABRA DE NOVO"
		return
	# o Render grátis dorme: a primeira conexão pode levar cerca de 1 minuto para acordar
	if _ready_chat:
		_status.text = ""
	elif _wait > 90.0:
		_status.text = "SERVIDOR SEM CHAT"
	elif _wait > 8.0:
		_status.text = "ACORDANDO O SERVIDOR... (ATÉ 1 MIN)"
	else:
		_status.text = "CONECTANDO..."
	if state != WebSocketPeer.STATE_OPEN:
		return
	if not _joined_hello:
		_joined_hello = true
		# o chat_join só vai depois do "welcome": o servidor ignora tudo que chega antes do login terminar
		_send_json({"t": "hello", "v": Online.PROTOCOL, "name": GameSettings.get_nickname(), "id": GameSettings.get_profile_id(),
			"token": Supa.access_token,   # o servidor confere quem você é e diz se tem selo e clube
			"region": _my_region()})
	_ping_t += delta
	if _ping_t >= 2.0:   # mantém a conexão viva (o servidor derruba quem fica calado)
		_ping_t = 0.0
		_send_json({"t": "ping", "n": 0})
	while _ws.get_available_packet_count() > 0:
		var m: Variant = JSON.parse_string(_ws.get_packet().get_string_from_utf8())
		if not m is Dictionary:
			continue
		if m.get("t") == "welcome":
			_send_json({"t": "chat_join"})
		elif m.get("t") == "chat_ready":
			_ready_chat = true
		elif m.get("t") == "chat" and _history.has(m.get("ch")):
			_on_message(m)


func _on_message(m: Dictionary) -> void:
	var ch := str(m["ch"])
	var msg := {"name": str(m.get("name", "?")), "text": str(m.get("text", "")), "verified": str(m.get("verified", "")),
		"region": str(m.get("region", "br")), "tag": str(m.get("tag", ""))}
	_history[ch].append(msg)
	if _history[ch].size() > KEEP:
		_history[ch].pop_front()
		if ch == _channel and _list.get_child_count() > 0:
			var first := _list.get_child(0)
			_list.remove_child(first)
			first.queue_free()
	if ch == _channel:
		_add_message(msg)


func _send_json(data: Dictionary) -> void:
	_ws.send_text(JSON.stringify(data))


func _send() -> void:
	var text := _edit.text.strip_edges()
	if text.is_empty() or _ws == null or not _ready_chat or _ws.get_ready_state() != WebSocketPeer.STATE_OPEN:
		return
	if _channel == "club" and not _has_club():
		return
	_send_json({"t": "chat", "ch": _channel, "text": text})
	_edit.call_deferred("grab_focus")
	_edit.clear()


# ---------- tela ----------
func _select(channel: String) -> void:
	_channel = channel
	for key in _tabs:
		_style_button(_tabs[key], NAVY if key == channel else DARK, 0)
	for c in _list.get_children():
		_list.remove_child(c)
		c.queue_free()
	if channel == "club" and not _has_club():
		var l := _label("Você ainda não está em um clube.\nEntre ou crie um em CLUBE no menu.", 24, Color(1, 1, 1, 0.85))
		l.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		l.size_flags_horizontal = SIZE_EXPAND_FILL
		_list.add_child(l)
		return
	for msg in _history[channel]:
		_add_message(msg)


## Uma mensagem: [TAG] nome + selo + bandeira, e o texto embaixo em branco.
func _add_message(msg: Dictionary) -> void:
	var box := VBoxContainer.new()
	box.add_theme_constant_override("separation", -2)
	box.size_flags_horizontal = SIZE_EXPAND_FILL
	var head := HBoxContainer.new()
	head.add_theme_constant_override("separation", 8)
	box.add_child(head)
	if str(msg["tag"]) != "":
		head.add_child(_label("[%s]" % msg["tag"], 26, Color(1, 1, 1, 0.75)))
	var mine: bool = str(msg["name"]) == GameSettings.get_nickname()
	head.add_child(_label(str(msg["name"]), 28, MINE_COLOR if mine else NAME_COLOR))
	var badge := VerifiedBadge.make(str(msg["verified"]), 24.0)
	if badge != null:
		head.add_child(badge)
	var flag := TextureRect.new()
	flag.texture = Flags.texture(str(msg["region"]))
	flag.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	flag.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
	flag.custom_minimum_size = Vector2(30, 22)
	flag.mouse_filter = Control.MOUSE_FILTER_IGNORE
	head.add_child(flag)
	var body := _label(str(msg["text"]), 28, Color.WHITE)
	body.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	body.size_flags_horizontal = SIZE_EXPAND_FILL
	body.custom_minimum_size.x = 10
	box.add_child(body)
	_list.add_child(box)
	_scroll_to_end()


func _scroll_to_end() -> void:
	await get_tree().process_frame
	if is_inside_tree():
		_scroll.scroll_vertical = int(_scroll.get_v_scroll_bar().max_value)
