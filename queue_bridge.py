#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""HTTP bridge that turns a POST into a conversation_queue JSON file.

The Even G2 app runs inside a WebView on the phone: it cannot write to disk, and
``AddMessage`` is registered as a SignedMessage trigger that needs the hot wallet
private key. This bridge does the one thing the app cannot - drop a queue file
that ``workflows/conversation_queue_monitor.py`` picks up, signs and runs.

The Serendipity app is not modified. This only imports its helpers.

Run from the spellbook repo root:

    source .venv/bin/activate
    python3 apps/Serendipity/G2/queue_bridge.py --port 5055

Then point the G2 app at http://<this-machine-lan-ip>:5055 and add that origin to
app.json -> permissions[].whitelist.

Endpoints:

    GET  /health        -> {"status": "ok", "queue_dir": "...", "pending": 0}
    GET  /agents        -> {"agent_names": ["..."]}
    GET  /conversation  -> latest user/agent message for a conversation
    POST /queue         -> {"agent": "...", "content": "...", "conversation_id": ""}
    POST /transcribe    -> raw PCM s16le @ 16 kHz mono in, {"text": "..."} out
"""

import argparse
import io
import json
import os
import sys
import threading
import time
import wave
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from apps.Serendipity.conversationhelpers import SERENDIPITY_DIR, get_conversation  # noqa: E402
from helpers.jsonhelpers import load_from_json_file, save_to_json_file  # noqa: E402
from helpers.loghelpers import LOG  # noqa: E402

QUEUE_DIR = os.path.join(SERENDIPITY_DIR, 'conversation_queue')

# The G2 mic emits PCM s16le @ 16 kHz mono, 100 ms (3,200 bytes) per audioEvent.
PCM_SAMPLE_RATE = 16000
PCM_SAMPLE_WIDTH = 2
PCM_CHANNELS = 1

WHISPER_MODEL_PATH = os.path.join(REPO_ROOT, 'models', 'stt', 'systran_faster-whisper-tiny')

# Senders that are conversation plumbing rather than something a human said.
NON_USER_SENDERS = ('INFO', 'ERROR', 'WARNING', 'DEBUG', 'CRITICAL', 'THOUGHTS', 'TOOLREQUEST', 'SERENDIPITY')

# Added to every queued request so the agent answers short enough for the HUD.
HUD_ROLE = 'HUD'

_whisper_model = None
_whisper_lock = threading.Lock()


def get_whisper_model():
    """Lazily load the faster-whisper model on the first transcription request."""
    global _whisper_model
    with _whisper_lock:
        if _whisper_model is None:
            from faster_whisper import WhisperModel
            LOG.info('Loading WhisperModel from %s' % WHISPER_MODEL_PATH)
            _whisper_model = WhisperModel(model_size_or_path=WHISPER_MODEL_PATH, device='cpu', compute_type='int8')
        return _whisper_model


def transcribe_pcm(pcm_bytes):
    """Transcribe raw PCM s16le @ 16 kHz mono.

    :param pcm_bytes: raw little-endian signed 16-bit samples
    :return: dict with text, duration_seconds and calculation_time
    :raises ValueError: when there is not enough audio to transcribe
    """
    if not pcm_bytes:
        raise ValueError('empty audio body')

    # Drop a trailing odd byte so wave does not reject the frame data.
    if len(pcm_bytes) % PCM_SAMPLE_WIDTH != 0:
        pcm_bytes = pcm_bytes[:len(pcm_bytes) - (len(pcm_bytes) % PCM_SAMPLE_WIDTH)]

    duration_seconds = len(pcm_bytes) / float(PCM_SAMPLE_RATE * PCM_SAMPLE_WIDTH * PCM_CHANNELS)
    if duration_seconds < 0.3:
        raise ValueError('audio too short: %.2fs' % duration_seconds)

    started_at = time.time()

    wav_buffer = io.BytesIO()
    with wave.open(wav_buffer, 'wb') as wav_file:
        wav_file.setnchannels(PCM_CHANNELS)
        wav_file.setsampwidth(PCM_SAMPLE_WIDTH)
        wav_file.setframerate(PCM_SAMPLE_RATE)
        wav_file.writeframes(pcm_bytes)
    wav_buffer.seek(0)

    model = get_whisper_model()
    segments, _info = model.transcribe(wav_buffer, beam_size=5, language='en', max_new_tokens=128, condition_on_previous_text=False)

    text = ' '.join(segment.text.strip() for segment in segments).strip()

    return {'text': text,
            'duration_seconds': round(duration_seconds, 2),
            'calculation_time': round(time.time() - started_at, 2)}


def list_agents():
    """List the agents available under SERENDIPITY_DIR/agents.

    :return: dict with agent_names sorted alphabetically
    """
    agents_dir = os.path.join(SERENDIPITY_DIR, 'agents')
    if not os.path.isdir(agents_dir):
        return {'agent_names': []}

    agent_names = sorted(name for name in os.listdir(agents_dir)
                         if os.path.isdir(os.path.join(agents_dir, name)))

    return {'agent_names': agent_names}


def read_conversation(agent, conversation_id, folder_name='default', since=None):
    """Read a conversation file and return the latest user and agent messages.

    :param agent: agent name
    :param conversation_id: conversation id
    :param folder_name: folder the conversation lives in
    :param since: optional unix timestamp; sets has_new_reply when the newest
                  agent message is newer than this
    :return: dict describing the conversation
    :raises ValueError: on invalid input or a missing conversation
    """
    if not agent:
        raise ValueError('agent is required')

    if not conversation_id:
        raise ValueError('conversation_id is required')

    folder_name = folder_name or 'default'
    conversation_filename = os.path.join(SERENDIPITY_DIR, 'agents', agent, 'folders', folder_name, '%s.json' % conversation_id)

    if not os.path.isfile(conversation_filename):
        raise ValueError('conversation not found: %s' % conversation_id)

    data = load_from_json_file(filename=conversation_filename)
    if not data:
        raise ValueError('conversation file is empty: %s' % conversation_id)

    messages = data.get('messages', [])

    def text_of(message):
        return (message.get('text_only_parts') or message.get('content') or '').strip()

    user_messages = [message for message in messages
                     if message.get('sender') != agent and message.get('sender') not in NON_USER_SENDERS]
    agent_messages = [message for message in messages if message.get('sender') == agent]

    last_user = user_messages[-1] if user_messages else None
    last_agent = agent_messages[-1] if agent_messages else None
    last_agent_timestamp = last_agent.get('timestamp') if last_agent else None

    return {'conversation_id': conversation_id,
            'agent': agent,
            'folder_name': folder_name,
            'message_count': len(messages),
            'last_user_message': text_of(last_user) if last_user else '',
            'last_agent_message': text_of(last_agent) if last_agent else '',
            'last_agent_timestamp': last_agent_timestamp,
            'has_new_reply': bool(last_agent_timestamp and since is not None and last_agent_timestamp > since)}


def hud_roles(agent, conversation):
    """Roles for a HUD request: the conversation's roles plus 'HUD'.

    AddMessage replaces the conversation's enabled_roles with whatever the queue
    file carries, so the existing roles have to be carried over explicitly.

    :param agent: agent name
    :param conversation: the Conversation the request belongs to
    :return: list of role names
    """
    roles = list(conversation.enabled_roles or [])

    if not roles:
        settings_file = os.path.join(SERENDIPITY_DIR, 'agents', agent, 'settings.json')
        settings = load_from_json_file(filename=settings_file) if os.path.isfile(settings_file) else {}
        roles = list(settings.get('default_roles') or [])

    if HUD_ROLE not in roles:
        roles.append(HUD_ROLE)

    return roles


def queue_conversation(payload):
    """Create or load the conversation, then write the queue file.

    :param payload: dict with agent, content and optional conversation_id,
                    folder_name, sender and runs_left
    :return: dict describing the queued conversation
    :raises ValueError: on invalid input
    """
    agent = payload.get('agent')
    content = payload.get('content')
    conversation_id = payload.get('conversation_id') or ''
    folder_name = payload.get('folder_name') or 'default'
    sender = payload.get('sender')

    if not agent:
        raise ValueError('agent is required')

    if content is None or str(content).strip() == '':
        raise ValueError('content is required')

    if not os.path.isdir(os.path.join(SERENDIPITY_DIR, 'agents', agent)):
        raise ValueError('agent not found: %s' % agent)

    try:
        runs_left = int(payload.get('runs_left', 3))
    except (TypeError, ValueError):
        raise ValueError('runs_left must be an integer')

    conversation = get_conversation(agent=agent, conversation_id=conversation_id, folder_name=folder_name)
    if conversation is None:
        raise ValueError('unable to create or load conversation')

    is_new_conversation = conversation_id == ''
    actual_conversation_id = conversation.conversation_id

    os.makedirs(QUEUE_DIR, exist_ok=True)

    queue_item = {'agent': agent,
                  'conversation_id': actual_conversation_id,
                  'folder_name': folder_name,
                  'content': content,
                  'queued_by': 'EvenG2',
                  'timestamp': datetime.now().isoformat(),
                  'runs_left': runs_left,
                  'enabled_roles': hud_roles(agent, conversation)}

    if sender:
        queue_item['sender'] = sender

    queue_filename = os.path.join(QUEUE_DIR, '%s_g2_%s.json' % (agent, actual_conversation_id))
    save_to_json_file(filename=queue_filename, data=queue_item)

    LOG.info('Queued conversation for agent %s with conversation_id %s' % (agent, actual_conversation_id))

    return {'success': True,
            'agent': agent,
            'conversation_id': actual_conversation_id,
            'folder_name': folder_name,
            'is_new_conversation': is_new_conversation,
            'queue_file': os.path.basename(queue_filename)}


def pending_count():
    """Number of queue files waiting to be picked up."""
    if not os.path.isdir(QUEUE_DIR):
        return 0
    return len([name for name in os.listdir(QUEUE_DIR) if name.endswith('.json')])


class QueueBridgeHandler(BaseHTTPRequestHandler):
    """Minimal JSON handler with permissive CORS for the Even App WebView."""

    server_version = 'SerendipityG2Bridge/0.1'

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_cors_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Max-Age', '86400')

    def _path(self):
        return self.path.split('?')[0].rstrip('/') or '/'

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def _read_body(self):
        """Read the raw request body, returning b'' when there is none."""
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        return self.rfile.read(length) if length > 0 else b''

    def _handle_transcribe(self):
        try:
            result = transcribe_pcm(self._read_body())
        except ValueError as ex:
            self._send_json(400, {'error': str(ex)})
            return
        except Exception as ex:
            LOG.error('Transcription failed: %s' % ex)
            self._send_json(500, {'error': 'internal error: %s' % ex})
            return
        self._send_json(200, result)

    def do_GET(self):
        path = self._path()

        if path == '/health':
            self._send_json(200, {'status': 'ok',
                                  'queue_dir': QUEUE_DIR,
                                  'pending': pending_count()})
            return

        if path == '/agents':
            self._send_json(200, list_agents())
            return

        if path == '/conversation':
            query = parse_qs(urlparse(self.path).query)
            try:
                since = float(query['since'][0]) if query.get('since') else None
                result = read_conversation(agent=(query.get('agent') or [''])[0],
                                           conversation_id=(query.get('conversation_id') or [''])[0],
                                           folder_name=(query.get('folder_name') or ['default'])[0],
                                           since=since)
            except ValueError as ex:
                self._send_json(400, {'error': str(ex)})
                return
            except Exception as ex:
                LOG.error('Failed to read conversation: %s' % ex)
                self._send_json(500, {'error': 'internal error: %s' % ex})
                return
            self._send_json(200, result)
            return

        self._send_json(404, {'error': 'not found'})

    def do_POST(self):
        path = self._path()

        if path == '/transcribe':
            self._handle_transcribe()
            return

        if path != '/queue':
            self._send_json(404, {'error': 'not found'})
            return

        raw = self._read_body()

        try:
            payload = json.loads(raw.decode('utf-8')) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {'error': 'body must be valid JSON'})
            return

        if not isinstance(payload, dict):
            self._send_json(400, {'error': 'body must be a JSON object'})
            return

        try:
            result = queue_conversation(payload)
        except ValueError as ex:
            self._send_json(400, {'error': str(ex)})
            return
        except Exception as ex:
            LOG.error('Failed to queue conversation: %s' % ex)
            self._send_json(500, {'error': 'internal error: %s' % ex})
            return

        self._send_json(200, result)

    def log_message(self, fmt, *args):
        LOG.info('%s - %s' % (self.address_string(), fmt % args))


def main():
    parser = argparse.ArgumentParser(description='HTTP bridge that queues Serendipity conversations for the Even G2 app')
    parser.add_argument('--host', type=str, default='0.0.0.0', help='Address to bind (default: 0.0.0.0)')
    parser.add_argument('--port', type=int, default=5055, help='Port to listen on (default: 5055)')
    args = parser.parse_args()

    os.makedirs(QUEUE_DIR, exist_ok=True)

    server = ThreadingHTTPServer((args.host, args.port), QueueBridgeHandler)

    LOG.info('Queue bridge listening on http://%s:%s' % (args.host, args.port))
    LOG.info('Queue directory: %s' % QUEUE_DIR)
    print('GET  /health')
    print('GET  /agents')
    print('GET  /conversation?agent=...&conversation_id=...')
    print('POST /queue        {"agent": "...", "content": "...", "conversation_id": ""}')
    print('POST /transcribe   raw PCM s16le @ 16 kHz mono')

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nStopping queue bridge')
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
