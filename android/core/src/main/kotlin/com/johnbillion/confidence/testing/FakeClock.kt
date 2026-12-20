package com.johnbillion.confidence.testing

import com.johnbillion.confidence.sync.Cancellable
import com.johnbillion.confidence.sync.Clock

/** A clock that only moves when told to. Tasks due at the same time run in the order scheduled. */
class FakeClock(var time: Long = 1_766_188_800_000L) : Clock {
    private data class Task(val at: Long, val id: Long, val run: () -> Unit)

    private val tasks = mutableListOf<Task>()
    private var nextId = 0L

    override fun now(): Long = time

    override fun schedule(delayMs: Long, task: () -> Unit): Cancellable {
        val t = Task(time + maxOf(0, delayMs), nextId++, task)
        tasks += t
        return Cancellable { tasks.remove(t) }
    }

    /** Moves time forward, running every task that falls due on the way (including ones they schedule). */
    fun advance(ms: Long) {
        val end = time + ms
        while (true) {
            val next = tasks.filter { it.at <= end }.minWithOrNull(compareBy<Task>({ it.at }, { it.id })) ?: break
            tasks.remove(next)
            time = next.at
            next.run()
        }
        time = end
    }

    /** Runs everything due now. */
    fun runDue() = advance(0)

    val pending: Int get() = tasks.size
}
