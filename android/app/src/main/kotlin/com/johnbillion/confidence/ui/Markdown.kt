package com.johnbillion.confidence.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListBlock
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser

private val parser: Parser = Parser.builder().extensions(listOf(TablesExtension.create(), StrikethroughExtension.create())).build()

private fun Node.children(): List<Node> = generateSequence(firstChild) { it.next }.toList()

/** Renders [text] as Markdown: headings, emphasis, code, links, lists, quotes, tables and rules. */
@Composable
fun Markdown(text: String, modifier: Modifier = Modifier) {
    val doc = remember(text) { parser.parse(text) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        doc.children().forEach { Block(it) }
    }
}

@Composable
private fun Blocks(parent: Node, spacing: Int = 8) {
    Column(verticalArrangement = Arrangement.spacedBy(spacing.dp)) {
        parent.children().forEach { Block(it) }
    }
}

@Composable
private fun Block(node: Node) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    when (node) {
        is Paragraph -> Text(inline(node, colors.primary, colors.surfaceVariant), style = type.bodyLarge)
        is Heading -> Text(
            inline(node, colors.primary, colors.surfaceVariant),
            style = when (node.level) {
                1 -> type.titleLarge
                2 -> type.titleMedium
                else -> type.titleSmall
            }.copy(fontWeight = FontWeight.SemiBold),
        )
        is FencedCodeBlock -> CodeBlock(node.literal)
        is IndentedCodeBlock -> CodeBlock(node.literal)
        is HtmlBlock -> CodeBlock(node.literal)
        is BlockQuote -> Row(Modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(3.dp).fillMaxHeight().background(colors.outlineVariant))
            Box(Modifier.padding(start = 10.dp)) { Blocks(node) }
        }
        is ListBlock -> ListBlockView(node)
        is ThematicBreak -> HorizontalDivider(Modifier.padding(vertical = 4.dp))
        is TableBlock -> Table(node)
        else -> Text(plain(node), style = type.bodyLarge)
    }
}

@Composable
private fun ListBlockView(list: ListBlock) {
    val start = (list as? OrderedList)?.markerStartNumber ?: 1
    val delimiter = (list as? OrderedList)?.markerDelimiter ?: "."
    Column(verticalArrangement = Arrangement.spacedBy(if (list.isTight) 2.dp else 8.dp)) {
        list.children().filterIsInstance<ListItem>().forEachIndexed { i, item ->
            Row {
                Text(
                    if (list is OrderedList) "${start + i}$delimiter" else "•",
                    Modifier.widthIn(min = 20.dp).padding(end = 6.dp),
                    style = MaterialTheme.typography.bodyLarge,
                )
                Blocks(item, if (list.isTight) 2 else 8)
            }
        }
    }
}

@Composable
private fun CodeBlock(code: String) {
    Box(
        Modifier.fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(6.dp))
            .horizontalScroll(rememberScrollState())
            .padding(10.dp),
    ) {
        Text(code.trimEnd('\n'), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun Table(table: TableBlock) {
    val colors = MaterialTheme.colorScheme
    val rows = table.children().flatMap { it.children() }
    Box(Modifier.horizontalScroll(rememberScrollState()).border(1.dp, colors.outlineVariant, RoundedCornerShape(4.dp))) {
        Column {
            rows.forEachIndexed { r, row ->
                if (r > 0) HorizontalDivider(color = colors.outlineVariant)
                Row(Modifier.height(IntrinsicSize.Min)) {
                    row.children().filterIsInstance<TableCell>().forEachIndexed { c, cell ->
                        if (c > 0) Box(Modifier.width(1.dp).fillMaxHeight().background(colors.outlineVariant))
                        Text(
                            inline(cell, colors.primary, colors.surfaceVariant),
                            Modifier.widthIn(min = 48.dp, max = 240.dp).padding(horizontal = 8.dp, vertical = 4.dp),
                            style = MaterialTheme.typography.bodyMedium.let { if (cell.isHeader) it.copy(fontWeight = FontWeight.SemiBold) else it },
                        )
                    }
                }
            }
        }
    }
}

private val bareUrl = Regex("""\b(?:https?://|www\.)[^\s<>]+""", RegexOption.IGNORE_CASE)

/** Splits [text] into plain runs and bare URLs, trimming trailing punctuation and unmatched `)` as GFM does. */
internal fun autolinks(text: String): List<Pair<String, String?>> {
    val parts = mutableListOf<Pair<String, String?>>()
    var at = 0
    for (match in bareUrl.findAll(text)) {
        var url = match.value
        while (url.isNotEmpty()) {
            val last = url.last()
            url = when {
                last in "?!.,:*_~'\";" -> url.dropLast(1)
                last == ')' && url.count { it == ')' } > url.count { it == '(' } -> url.dropLast(1)
                else -> break
            }
        }
        if (url.isEmpty() || url.equals("www.", ignoreCase = true) || url.endsWith("://")) continue
        if (match.range.first > at) parts += text.substring(at, match.range.first) to null
        parts += url to if (url.startsWith("www.", ignoreCase = true)) "https://$url" else url
        at = match.range.first + url.length
    }
    if (at < text.length) parts += text.substring(at) to null
    return parts
}

private fun inline(node: Node, link: Color, codeBackground: Color): AnnotatedString = buildAnnotatedString {
    val linkStyle = TextLinkStyles(SpanStyle(color = link, textDecoration = TextDecoration.Underline))
    var inLink = false
    fun walk(n: Node) {
        when (n) {
            is org.commonmark.node.Text -> if (inLink) append(n.literal) else autolinks(n.literal).forEach { (text, url) ->
                if (url == null) append(text) else withLink(LinkAnnotation.Url(url, linkStyle)) { append(text) }
            }
            is Code -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBackground)) { append(n.literal) }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { n.children().forEach(::walk) }
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { n.children().forEach(::walk) }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { n.children().forEach(::walk) }
            is Link -> withLink(LinkAnnotation.Url(n.destination, linkStyle)) {
                inLink = true
                n.children().forEach(::walk)
                inLink = false
            }
            is Image -> n.children().forEach(::walk)
            // Agents write single line breaks meaning a new line, so keep them.
            is SoftLineBreak, is HardLineBreak -> append('\n')
            is HtmlInline -> append(n.literal)
            else -> n.children().forEach(::walk)
        }
    }
    node.children().forEach(::walk)
}

private fun plain(node: Node): String = buildString {
    fun walk(n: Node) {
        when (n) {
            is org.commonmark.node.Text -> append(n.literal)
            is Code -> append(n.literal)
            is SoftLineBreak, is HardLineBreak -> append('\n')
            else -> n.children().forEach(::walk)
        }
    }
    walk(node)
}
