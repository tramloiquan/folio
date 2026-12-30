"""
kernel_helper.py — joins Folio's pipe to the Python kernel of one notebook
- Reads one JSON command per line on standard input, and writes one JSON event per line
- Speaks to ipykernel over Unix sockets in a private folder, and opens no port
- Ends the kernel and the folder when Folio leaves or falls silent, or when the kernel dies
- Logs nothing: standard output carries the events, and the environment holds no logger
"""

######################################################################
# IMPORTS
######################################################################

from __future__ import annotations

import json, os, queue, select, shutil, signal, stat, sys, threading
import time, traceback
from typing import TypedDict

import zmq
from jupyter_client import BlockingKernelClient, KernelManager
from jupyter_client.kernelspec import KernelSpecManager

######################################################################
# CONSTANTS
######################################################################

# One wait for kernel messages while a cell runs, and while none does
POLL_MILLISECONDS = 50
IDLE_POLL_MILLISECONDS = 500
# Printed text is gathered this long, so many short lines arrive as a few events
STREAM_GATHER_SECONDS = 0.05
# A piece stays far under the core's limit, even when JSON escapes every character
MAX_TEXT_PIECE_CHAR_COUNT = 2_000_000
# - What the outputs of one run may hold together, printed text and pictures alike
# - Folio opens notebooks up to 20 MB, and a cell that prints without end would pass that
#   within seconds
MAX_RUN_CHAR_COUNT = 12_000_000
# The end of a print that is too long is kept, since a cell often says there how it went
MAX_TAIL_CHAR_COUNT = 100_000
LEFT_OUT_TEXT = (
    "\n[This cell has printed 12 MB, which is as much as Folio keeps of one run."
    " Only the last lines of the rest will show, once the cell ends.]\n"
)
# Events that wait for a slow reader before the kernel's messages wait too
MAX_WAITING_BYTE_COUNT = 16 * 1024 * 1024
# After the last command, the helper ends itself this much later at most
END_GRACE_SECONDS = 3
KERNEL_READY_SECONDS = 60
# A run that an interrupt hit outside its cell's code ends without an answer
MISSING_REPLY_SECONDS = 2
# A folder that names no helper yet may belong to one that is still starting
LEFTOVER_AGE_SECONDS = 600
FOLDER_PREFIX = "folio-k-"
PID_FILE_NAME = "helper.pid"
# - The folder of the notebook goes back on the path once ipykernel has loaded
# - Without debugpy no message can open the debugger's port
KERNEL_LAUNCHER = """
import sys
if sys.path and sys.path[0] == "":
    del sys.path[0]
sys.modules["debugpy"] = None
from ipykernel import kernelapp
kernelapp.launch_new_instance()
"""
# What a cell that asks for typed text says, in place of the words of ipykernel
NO_INPUT_TEXT = "This cell asks for typed input, which a notebook in Folio cannot give."
OUTPUT_TYPE_BY_MSG = {
    "stream": "stream",
    "display_data": "display_data",
    "execute_result": "execute_result",
    "error": "error",
}

######################################################################
# DATA MODELS
######################################################################


class RunTable(TypedDict):
    """What the helper knows about the runs it sent to the kernel."""
    cell_by_msg: dict[str, str]
    reply_by_msg: dict[str, dict]
    # The run number of each run that the kernel took, and when it was done with it
    count_by_msg: dict[str, int]
    idle_time_by_msg: dict[str, float]
    # A stop came before the kernel took the run
    is_interrupt_waiting: bool
    # Gathered text in its order: the cell, the stream's name, and the pieces
    text_list: list[tuple[str, str, list[str]]]
    # How much more each running cell may put out, and the end of what is left out
    room_by_cell: dict[str, int]
    tail_by_cell: dict[str, str]
    # Cells whose outputs go away as soon as the next one comes
    clear_cell_set: set[str]
    last_gather_time: float


class HelperState(TypedDict):
    """What the threads of the helper share."""
    private_folder: str
    quiet_seconds: float
    command_queue: queue.Queue
    # One byte wakes the main loop out of its wait
    wake_reader: int
    wake_writer: int
    # Encoded events, and None as the last entry
    event_queue: queue.Queue
    waiting_byte_count: int
    count_lock: threading.Lock
    last_command_time: float
    # When Folio said stop or closed the pipe, or None while it has not
    end_time: float | None
    kernel_group: int | None


######################################################################
# AUXILIARY FUNCTIONS
######################################################################


def _send(state: HelperState, event: dict) -> None:
    """
    - Hands one event to the thread that writes, so a slow reader never holds up a stop
    - A letter that UTF-8 cannot hold becomes a question mark

    Args:
        state: what the threads share
        event: the event, which JSON can hold

    Example:
        Input: {"ev": "idle"}
        Output: the line {"ev":"idle"} on its way to standard output
    """
    _line = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
    _content = (_line + "\n").encode("utf-8", "replace")
    with state["count_lock"]:
        state["waiting_byte_count"] += len(_content)
    state["event_queue"].put(_content)
    return


def _flush_text(state: HelperState, run_table: RunTable) -> None:
    """
    - Sends the gathered text of each cell and stream in pieces, then forgets it
    - Leaves out what is over the room of the run, apart from its end

    Args:
        state: what the threads share
        run_table: holds the gathered text, and the room of each run

    Example:
        Input: "a\\n" and "b\\n" of one cell on stdout
        Output: one output event with "a\\nb\\n"
    """
    for cell_id, name, piece_list in run_table["text_list"]:
        _whole_text = "".join(piece_list)
        _room = run_table["room_by_cell"].get(cell_id, MAX_RUN_CHAR_COUNT)
        _text = _whole_text[:_room]
        run_table["room_by_cell"][cell_id] = _room - len(_text)
        if len(_text) < len(_whole_text):
            if cell_id not in run_table["tail_by_cell"]:
                _text += LEFT_OUT_TEXT
            _tail = run_table["tail_by_cell"].get(cell_id, "") + _whole_text[_room:]
            run_table["tail_by_cell"][cell_id] = _tail[-MAX_TAIL_CHAR_COUNT:]
        for start in range(0, len(_text), MAX_TEXT_PIECE_CHAR_COUNT):
            _send(state, {"ev": "output", "id": cell_id, "output": {
                "output_type": "stream",
                "name": name,
                "text": _text[start:start + MAX_TEXT_PIECE_CHAR_COUNT],
            }})
    run_table["text_list"].clear()
    return


def _send_tail(state: HelperState, run_table: RunTable, cell_id: str) -> None:
    """
    - Sends the last lines of a print that was too long, from the start of a line
    - They go out over the room of the run, which is why they were kept apart

    Args:
        state: what the threads share
        run_table: holds the end of what was left out
        cell_id: the cell

    Example:
        Input: a cell that printed 30 MB and ends with "done"
        Output: its last 100,000 characters, with "done" at the end
    """
    _flush_text(state, run_table)
    _tail = run_table["tail_by_cell"].pop(cell_id, None)
    if _tail is not None:
        run_table["room_by_cell"][cell_id] = MAX_TAIL_CHAR_COUNT
        run_table["text_list"].append(
            (cell_id, "stdout", [_tail[_tail.find("\n") + 1:]]))
        _flush_text(state, run_table)
    return


def _kill_kernel(state: HelperState) -> None:
    """
    - Ends the kernel and every program its cells started, which share its process group

    Args:
        state: names the process group of the kernel

    Example:
        Input: a kernel whose cell runs `sleep 1000` in a program of its own
        Output: neither is left
    """
    _group = state["kernel_group"]
    if _group is not None:
        try:
            os.killpg(_group, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # the group has ended already
            state["kernel_group"] = None
    return


######################################################################
# REMOVE LEFTOVER FOLDERS FUNCTIONS
######################################################################


def _rlf_is_leftover(folder: str) -> bool:
    """
    - Tells whether a private folder has no helper that runs
    - A folder that names no helper yet counts only once it is old

    Args:
        folder: the full path of a folder beside the helper's own

    Returns:
        whether the folder can go

    Example:
        Input: a folder whose helper.pid names a process that has ended
        Output: True
    """
    _entry = os.lstat(folder)
    _pid_text = ""
    if os.path.isfile(os.path.join(folder, PID_FILE_NAME)):
        with open(os.path.join(folder, PID_FILE_NAME)) as _pid_file:
            _pid_text = _pid_file.read().strip()
    if not stat.S_ISDIR(_entry.st_mode) or _entry.st_uid != os.getuid():
        _is_leftover = False
    elif _pid_text.isdigit():
        try:
            os.kill(int(_pid_text), 0)
            _is_leftover = False
        except ProcessLookupError:
            _is_leftover = True
        except PermissionError:
            # the number belongs to another account's program by now
            _is_leftover = True
    else:
        _is_leftover = time.time() - _entry.st_mtime > LEFTOVER_AGE_SECONDS
    return _is_leftover


def remove_leftover_folders(private_folder: str) -> int:
    """
    - Removes the private folders of helpers that were killed, beside this one
    - Two helpers may do so at once, so a folder that is gone meanwhile is no fault

    Args:
        private_folder: the folder of this helper

    Returns:
        how many folders went

    Example:
        Input: a temporary folder with one folder of a dead helper
        Output: 1
    """
    _parent = os.path.dirname(os.path.abspath(private_folder))
    _removed_count = 0
    for name in os.listdir(_parent):
        _folder = os.path.join(_parent, name)
        try:
            if (name.startswith(FOLDER_PREFIX)
                    and name != os.path.basename(private_folder)
                    and _rlf_is_leftover(_folder)):
                shutil.rmtree(_folder, ignore_errors=True)
                _removed_count += 1
        except OSError:
            # another helper was faster, or the folder cannot be read
            continue
    return _removed_count


######################################################################
# START KERNEL FUNCTIONS
######################################################################


def _sk_write_spec(private_folder: str) -> str:
    """
    - Writes down how the kernel starts, where jupyter_client looks for it

    Args:
        private_folder: the folder of this helper

    Returns:
        the folder that holds the kernel's description

    Example:
        Input: "/tmp/folio-k-ab12"
        Output: "/tmp/folio-k-ab12/kernels", with folio/kernel.json inside
    """
    _kernels_folder = os.path.join(private_folder, "kernels")
    os.makedirs(os.path.join(_kernels_folder, "folio"))
    with open(os.path.join(_kernels_folder, "folio", "kernel.json"), "w") as _file:
        json.dump({
            "argv": [sys.executable, "-c", KERNEL_LAUNCHER, "-f", "{connection_file}"],
            "display_name": "Folio",
            "language": "python",
            "interrupt_mode": "signal",
        }, _file)
    return _kernels_folder


def start_kernel(state: HelperState) -> tuple[KernelManager, BlockingKernelClient]:
    """
    - Starts ipykernel over Unix sockets in the private folder, and waits until it answers
    - A program that a cell starts by its name is found in the environment first
    - IPython keeps its history and its settings in that folder too, so nothing stays behind

    Args:
        state: names the private folder, and learns the kernel's process group

    Returns:
        the manager of the kernel, and the client that speaks to it

    Example:
        Input: a private folder "/tmp/folio-k-ab12"
        Output: a kernel that answers, and its client
    """
    _folder = state["private_folder"]
    _spec_manager = KernelSpecManager(kernel_dirs=[_sk_write_spec(_folder)])
    _manager = KernelManager(
        kernel_name="folio",
        kernel_spec_manager=_spec_manager,
        transport="ipc",
        ip=os.path.join(_folder, "k"),
        connection_file=os.path.join(_folder, "kernel.json"),
    )
    _path_list = [os.path.dirname(sys.executable), os.environ.get("PATH", os.defpath)]
    _env = dict(
        os.environ,
        IPYTHONDIR=os.path.join(_folder, "ipython"),
        # `!python` and `!pytest` in a cell are those of the environment
        PATH=os.pathsep.join(_path_list),
        VIRTUAL_ENV=sys.prefix,
    )
    _manager.start_kernel(cwd=os.getcwd(), env=_env)
    state["kernel_group"] = _manager.provisioner.pid
    _client = _manager.client()
    # no message is dropped while Folio reads slowly, since a run ends with its last one
    _client.context.setsockopt(zmq.RCVHWM, 0)
    _client.start_channels()
    _client.wait_for_ready(timeout=KERNEL_READY_SECONDS)
    return _manager, _client


######################################################################
# PASS KERNEL MESSAGES FUNCTIONS
######################################################################


def _pkm_output_of(message: dict, run_table: RunTable, cell_id: str) -> dict:
    """
    - Turns one kernel message into an output as the notebook file stores it
    - A number that JSON does not know, such as NaN, becomes null
    - An output over the room of its run becomes an error output that names its size

    Args:
        message: a display_data, execute_result, or error message
        run_table: holds the room of each run
        cell_id: the cell of the message

    Returns:
        the output, in the form of the notebook format

    Example:
        Input: an execute_result message with {"text/plain": "3"}
        Output: {"output_type": "execute_result", "data": {"text/plain": "3"}, ...}
    """
    _type = message["header"]["msg_type"]
    _content = message["content"]
    _output = {"output_type": OUTPUT_TYPE_BY_MSG[_type]}
    if _type == "error":
        _output.update({key: _content[key] for key in ("ename", "evalue", "traceback")})
        if _content["ename"] == "StdinNotImplementedError":
            _output["evalue"] = NO_INPUT_TEXT
            # the lines of the cell say enough without those inside ipykernel
            _output["traceback"] = [
                line.replace(_content["evalue"], NO_INPUT_TEXT)
                for line in _content["traceback"]
                if "kernelbase.py" not in line
            ]
    else:
        _output.update(
            data=_content["data"],
            metadata=_content.get("metadata", {}),
        )
        if _type == "execute_result":
            _output["execution_count"] = _content.get("execution_count")
    _text = json.dumps(_output, ensure_ascii=False)
    _room = run_table["room_by_cell"].get(cell_id, MAX_RUN_CHAR_COUNT)
    if len(_text) > _room and _type != "error":
        _output = {
            "output_type": "error",
            "ename": "OutputTooLarge",
            "evalue": (
                f"This output holds {len(_text) / 1_000_000:.1f} MB,"
                " and Folio keeps at most 12 MB of the outputs of one run."
            ),
            "traceback": [],
        }
    else:
        run_table["room_by_cell"][cell_id] = _room - len(_text)
        _output = json.loads(_text, parse_constant=lambda name: None)
    return _output


def _pkm_clear(state: HelperState, run_table: RunTable, cell_id: str) -> None:
    """
    - Says that a cell took its outputs away, which gives its run the whole room again

    Args:
        state: what the threads share
        run_table: the runs under way
        cell_id: the cell

    Example:
        Input: a progress display that draws itself anew each second
        Output: {"ev": "cleared", "id": "a1"}
    """
    _flush_text(state, run_table)
    run_table["clear_cell_set"].discard(cell_id)
    run_table["room_by_cell"].pop(cell_id, None)
    run_table["tail_by_cell"].pop(cell_id, None)
    _send(state, {"ev": "cleared", "id": cell_id})
    return


def _pkm_read_iopub(state: HelperState, client: BlockingKernelClient,
        run_table: RunTable) -> None:
    """
    - Passes on what the kernel broadcast about the runs: their start, state, and outputs
    - Stops early when Folio reads too slowly, and goes on in the next round

    Args:
        state: what the threads share
        client: speaks to the kernel
        run_table: the runs under way

    Example:
        Input: a cell that shows a table
        Output: busy, started, output, and idle
    """
    while (client.iopub_channel.msg_ready()
            and state["waiting_byte_count"] < MAX_WAITING_BYTE_COUNT):
        _message = client.get_iopub_msg(timeout=0)
        _msg_id = _message["parent_header"].get("msg_id")
        _cell_id = run_table["cell_by_msg"].get(_msg_id)
        _type = _message["header"]["msg_type"]
        _content = _message["content"]
        if _cell_id is None:
            continue
        if _type in OUTPUT_TYPE_BY_MSG and _cell_id in run_table["clear_cell_set"]:
            _pkm_clear(state, run_table, _cell_id)
        if _type == "status" and _content["execution_state"] == "idle":
            _flush_text(state, run_table)
            run_table["idle_time_by_msg"][_msg_id] = time.monotonic()
            _send(state, {"ev": "idle"})
        elif _type == "status" and _content["execution_state"] == "busy":
            _send(state, {"ev": "busy"})
        elif _type == "execute_input":
            _send(state, {
                "ev": "started",
                "id": _cell_id,
                "count": _content["execution_count"],
            })
            run_table["count_by_msg"][_msg_id] = _content["execution_count"]
            if run_table["is_interrupt_waiting"]:
                run_table["is_interrupt_waiting"] = False
                os.killpg(state["kernel_group"], signal.SIGINT)
        elif _type == "stream":
            _text_list = run_table["text_list"]
            if not _text_list or _text_list[-1][:2] != (_cell_id, _content["name"]):
                _text_list.append((_cell_id, _content["name"], []))
            _text_list[-1][2].append(_content["text"])
        elif _type == "clear_output" and _content.get("wait"):
            run_table["clear_cell_set"].add(_cell_id)
        elif _type == "clear_output":
            _pkm_clear(state, run_table, _cell_id)
        elif _type in OUTPUT_TYPE_BY_MSG:
            if _type == "error":
                # an error is the last word of its cell, so the last lines come before it
                _send_tail(state, run_table, _cell_id)
            _flush_text(state, run_table)
            _send(state, {
                "ev": "output",
                "id": _cell_id,
                "output": _pkm_output_of(_message, run_table, _cell_id),
            })
    return


def _pkm_read_replies(client: BlockingKernelClient, run_table: RunTable) -> None:
    """
    - Keeps each answer to a run until everything the cell printed has arrived

    Args:
        client: speaks to the kernel
        run_table: the runs under way

    Example:
        Input: the answer {"status": "ok", "execution_count": 3}
        Output: the answer kept beside its run
    """
    while client.shell_channel.msg_ready():
        _reply = client.get_shell_msg(timeout=0)
        _msg_id = _reply["parent_header"].get("msg_id")
        if _msg_id in run_table["cell_by_msg"]:
            run_table["reply_by_msg"][_msg_id] = _reply["content"]
    return


def pass_kernel_messages(state: HelperState, client: BlockingKernelClient,
        run_table: RunTable) -> None:
    """
    - Passes the kernel's messages on, and says done for a run that is complete
    - A run is complete with both its answer and the kernel's idle, since outputs can arrive
      after the answer; a run that was taken off has no output to wait for
    - The help that `name?` asks for comes with the answer, and is shown as printed text

    Args:
        state: what the threads share
        client: speaks to the kernel
        run_table: the runs under way

    Example:
        Input: a cell that ended well as run 3
        Output: {"ev": "done", "id": "a1", "count": 3, "status": "ok"}
    """
    _pkm_read_iopub(state, client, run_table)
    _pkm_read_replies(client, run_table)
    for msg_id, idle_time in run_table["idle_time_by_msg"].items():
        if time.monotonic() - idle_time > MISSING_REPLY_SECONDS:
            run_table["reply_by_msg"].setdefault(msg_id, {
                "status": "error",
                "execution_count": run_table["count_by_msg"].get(msg_id),
            })
    for msg_id, reply in list(run_table["reply_by_msg"].items()):
        _is_aborted = reply["status"] not in ("ok", "error")
        if msg_id not in run_table["idle_time_by_msg"] and not _is_aborted:
            continue
        _cell_id = run_table["cell_by_msg"].pop(msg_id)
        for payload in reply.get("payload") or []:
            _help_text = (payload.get("data") or {}).get("text/plain")
            if payload.get("source") == "page" and _help_text:
                run_table["text_list"].append((_cell_id, "stdout", [_help_text]))
        _send_tail(state, run_table, _cell_id)
        run_table["room_by_cell"].pop(_cell_id, None)
        _send(state, {
            "ev": "done",
            "id": _cell_id,
            "count": None if _is_aborted else reply.get("execution_count"),
            "status": "aborted" if _is_aborted else reply["status"],
        })
        del run_table["reply_by_msg"][msg_id]
        run_table["idle_time_by_msg"].pop(msg_id, None)
        run_table["count_by_msg"].pop(msg_id, None)
        run_table["clear_cell_set"].discard(_cell_id)
    if time.monotonic() - run_table["last_gather_time"] > STREAM_GATHER_SECONDS:
        _flush_text(state, run_table)
        run_table["last_gather_time"] = time.monotonic()
    return


######################################################################
# HANDLE COMMANDS FUNCTIONS
######################################################################


def _hc_restart(state: HelperState, manager: KernelManager,
        client: BlockingKernelClient, run_table: RunTable) -> None:
    """
    - Ends the kernel with all its programs, forgets the runs, and starts a fresh one

    Args:
        state: what the threads share
        manager: the manager of the kernel
        client: speaks to the kernel
        run_table: the runs under way

    Example:
        Input: a cell that ignores the interrupt
        Output: {"ev": "restarted"}, and the next run counts from 1
    """
    _flush_text(state, run_table)
    _kill_kernel(state)
    manager.restart_kernel(now=True)
    state["kernel_group"] = manager.provisioner.pid
    for name in ("cell_by_msg", "reply_by_msg", "count_by_msg",
            "idle_time_by_msg", "clear_cell_set", "room_by_cell", "tail_by_cell"):
        run_table[name].clear()
    run_table["is_interrupt_waiting"] = False
    client.wait_for_ready(timeout=KERNEL_READY_SECONDS)
    _send(state, {"ev": "restarted"})
    return


def handle_commands(state: HelperState, manager: KernelManager,
        client: BlockingKernelClient, run_table: RunTable) -> bool:
    """
    - Carries out each command that waits, in the order Folio sent them
    - The kernel ignores an interrupt until it has taken the run, so a stop waits for that

    Args:
        state: what the threads share
        manager: the manager of the kernel
        client: speaks to the kernel
        run_table: the runs under way

    Returns:
        whether the helper goes on

    Example:
        Input: {"op": "run", "id": "a1", "code": "1 + 2"}
        Output: True, and the cell on its way to the kernel
    """
    _is_going_on = True
    while _is_going_on and not state["command_queue"].empty():
        _command = state["command_queue"].get()
        _op = _command["op"]
        if _op == "stop":
            _is_going_on = False
        elif _op == "run":
            _msg_id = client.execute(
                _command["code"], allow_stdin=False, store_history=True)
            run_table["cell_by_msg"][_msg_id] = _command["id"]
        elif _op == "interrupt":
            _msg_id = next(iter(run_table["cell_by_msg"]), None)
            if _msg_id in run_table["count_by_msg"]:
                os.killpg(state["kernel_group"], signal.SIGINT)
            else:
                run_table["is_interrupt_waiting"] = _msg_id is not None
        elif _op == "restart":
            _hc_restart(state, manager, client, run_table)
    return _is_going_on


######################################################################
# RUN HELPER FUNCTIONS
######################################################################


def _rh_read_input(state: HelperState) -> None:
    """
    - Reads commands from standard input until it ends, which counts as a stop
    - Runs on a thread of its own, so a sign of life counts while the main loop is busy

    Args:
        state: what the threads share

    Example:
        Input: the line {"op": "ping"}, and then the end of the input
        Output: a new time of the last command, and then a stop
    """
    for raw_line in sys.stdin.buffer:
        _command = json.loads(raw_line)
        state["last_command_time"] = time.monotonic()
        if _command["op"] == "stop":
            break
        if _command["op"] != "ping":
            state["command_queue"].put(_command)
            os.write(state["wake_writer"], b"x")
    state["end_time"] = time.monotonic()
    state["command_queue"].put({"op": "stop"})
    os.write(state["wake_writer"], b"x")
    return


def _rh_write_events(state: HelperState, event_stream) -> None:
    """
    - Writes the events in their order, on a thread of its own
    - A reader that is gone ends the writing, and the end of the input ends the helper

    Args:
        state: what the threads share
        event_stream: the pipe to Folio

    Example:
        Input: the encoded event {"ev":"idle"}
        Output: the same bytes on the pipe
    """
    while (_content := state["event_queue"].get()) is not None:
        event_stream.write(_content)
        event_stream.flush()
        with state["count_lock"]:
            state["waiting_byte_count"] -= len(_content)
    return


def _rh_watch_end(state: HelperState) -> None:
    """
    - Ends the helper by force when its main loop does not follow a stop or a silence
    - Such a loop waits for a kernel that starts, or for one that no longer answers

    Args:
        state: what the threads share

    Example:
        Input: a stop while a kernel needs a minute to start
        Output: no kernel, no folder, and no helper after 3 seconds
    """
    while True:
        time.sleep(0.25)
        _now = time.monotonic()
        _end_time = state["end_time"]
        _silent_seconds = _now - state["last_command_time"]
        if ((_end_time is not None and _now - _end_time > END_GRACE_SECONDS)
                or _silent_seconds > state["quiet_seconds"] + END_GRACE_SECONDS):
            _rh_end(state)


def _rh_end(state: HelperState) -> None:
    """
    - Ends the kernel, removes the private folder, and ends this process at once

    Args:
        state: what the threads share

    Example:
        Input: a kernel that runs
        Output: no kernel, no private folder, and no helper
    """
    _kill_kernel(state)
    shutil.rmtree(state["private_folder"], ignore_errors=True)
    os._exit(0)


def _rh_wait(state: HelperState, client: BlockingKernelClient,
        run_table: RunTable) -> None:
    """
    - Waits for a message of the kernel or a command of Folio, whichever comes first
    - Leaves the kernel's messages alone while Folio still has many events to read

    Args:
        state: what the threads share
        client: speaks to the kernel
        run_table: tells whether a run is under way

    Example:
        Input: no run under way, and a command after 100 ms
        Output: the end of the wait after 100 ms
    """
    _poller = zmq.Poller()
    _poller.register(state["wake_reader"], zmq.POLLIN)
    if state["waiting_byte_count"] < MAX_WAITING_BYTE_COUNT:
        _poller.register(client.iopub_channel.socket, zmq.POLLIN)
        _poller.register(client.shell_channel.socket, zmq.POLLIN)
    _is_running = bool(run_table["cell_by_msg"])
    _ready_dict = dict(_poller.poll(
        POLL_MILLISECONDS if _is_running else IDLE_POLL_MILLISECONDS))
    if state["wake_reader"] in _ready_dict:
        os.read(state["wake_reader"], 4096)
    return


def run_helper() -> None:
    """
    - Joins Folio's pipe to one kernel until Folio leaves, falls silent, or the kernel dies
    - Everything but the events goes to standard error, whatever writes it

    Example:
        Input: commands on standard input
        Output: events on standard output, and no kernel or folder left at the end
    """
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    _event_stream = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    _wake_reader, _wake_writer = os.pipe()
    _state: HelperState = {
        "private_folder": sys.argv[2],
        "quiet_seconds": float(sys.argv[3]),
        "command_queue": queue.Queue(),
        "wake_reader": _wake_reader,
        "wake_writer": _wake_writer,
        "event_queue": queue.Queue(),
        "waiting_byte_count": 0,
        "count_lock": threading.Lock(),
        "last_command_time": time.monotonic(),
        "end_time": None,
        "kernel_group": None,
    }
    _run_table: RunTable = {
        "cell_by_msg": {},
        "reply_by_msg": {},
        "count_by_msg": {},
        "idle_time_by_msg": {},
        "is_interrupt_waiting": False,
        "text_list": [],
        "room_by_cell": {},
        "tail_by_cell": {},
        "clear_cell_set": set(),
        "last_gather_time": time.monotonic(),
    }
    _writer = threading.Thread(
        target=_rh_write_events, args=(_state, _event_stream), daemon=True)
    _writer.start()
    try:
        with open(os.path.join(sys.argv[2], PID_FILE_NAME), "w") as _pid_file:
            _pid_file.write(str(os.getpid()))
        for target in (_rh_read_input, _rh_watch_end):
            threading.Thread(target=target, args=(_state,), daemon=True).start()
        remove_leftover_folders(sys.argv[2])
        _manager, _client = start_kernel(_state)
        _send(_state, {"ev": "ready", "python": sys.version.split()[0]})
        _is_going_on = True
        while _is_going_on:
            _rh_wait(_state, _client, _run_table)
            _is_alive = _manager.is_alive()
            pass_kernel_messages(_state, _client, _run_table)
            if not _is_alive:
                _flush_text(_state, _run_table)
                _send(_state, {"ev": "died"})
                _is_going_on = False
            elif (time.monotonic() - _state["last_command_time"]
                    > _state["quiet_seconds"]):
                _send(_state, {"ev": "quiet_stop"})
                _is_going_on = False
            else:
                _is_going_on = handle_commands(
                    _state, _manager, _client, _run_table)
    except Exception:
        sys.stderr.write(traceback.format_exc())
        sys.stderr.flush()
    finally:
        _state["event_queue"].put(None)
        _writer.join(END_GRACE_SECONDS)
        _rh_end(_state)
    return


if __name__ == "__main__":
    run_helper()
