package com.taskbot.discord_task_bot

import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.runApplication

@SpringBootApplication
class DiscordTaskBotApplication

fun main(args: Array<String>) {
	runApplication<DiscordTaskBotApplication>(*args)
}
