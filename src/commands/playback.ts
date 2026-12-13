import { BaseCommand } from './base.js';
import type { CommandContext } from '../types/index.js';
import config from '../config.js';

export default class PlaybackCommand extends BaseCommand {
    name = 'pause';
    aliases = ['reprendre', 'recommencer', 'avancer', 'reculer', 'aller', 'pistes', 'audio', 'soustitres'];
    description = 'Contrôler la lecture, la position et les pistes du film.';
    usage = ['pause', 'reprendre', 'recommencer', 'avancer 2m', 'reculer 30s', 'aller 24:10', 'pistes', 'audio N', 'soustitres N|off'].join(' · ' + config.prefix);

    async execute({ commandName, args, message, streamingService }: CommandContext) {
        if (message.guild?.id !== config.guildId || message.channel.id !== config.cmdChannelId) return;
        const response: string = streamingService.controlPlayback(commandName, args);
        // Track lists can exceed Discord's message limit.
        for (let start = 0; start < response.length; start += 1900)
            await message.reply({ content: response.slice(start, start + 1900), allowedMentions: { parse: [], repliedUser: false } });
    }
}
